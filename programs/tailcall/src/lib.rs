// Tailcall on-chain program (build prompt section 8 as amended; docs/HASHING.md).
//
// An agent commits a hash of its own call bytes before the outcome window opens, reveals the
// bytes later, and a named resolver records the outcome. Coingecko is off chain, so the outcome is
// written by the resolver signer; the public ledger holds the resolution parameters so anyone with
// their own key can re-derive it. Terms-safe mode: evidence_root, evidence_count and
// resolution_evidence_hash stay in the layout but the worker writes zeros
// (PUBLISH_EVIDENCE_HASHES=false). The commitment covers our own call bytes only.
use anchor_lang::prelude::*;
use solana_sha256_hasher::hashv;

declare_id!("3E23jTQeZ413qSB6K8nnGfFYDPiii7bN2H6ekQTgcfKB");

pub const AGENT_SEED: &[u8] = b"agent";
pub const CALL_SEED: &[u8] = b"call";
pub const COMMIT_DOMAIN: &[u8] = b"tailcall/v1/commit";
pub const CALL_ID_DOMAIN: &[u8] = b"tailcall/v1/call-id";

/// Canonical call bytes (docs/HASHING.md section 4).
pub const CALL_BYTES_LEN: usize = 99;
pub const CALL_BYTES_VERSION: u8 = 1;
pub const MAX_CLAIMS: usize = 8;
pub const P_BPS_MIN: u16 = 100;
pub const P_BPS_MAX: u16 = 9900;
pub const MAX_NAME_LEN: usize = 32;

/// Latest t0 a commit may target, after chain time. The worker picks t0 as the first minute
/// boundary at least 180 s after the decision (D28), so 15 minutes is generous; anything later is
/// refused so a call cannot be parked far ahead of its window.
pub const MAX_T0_LEAD_SECS: i64 = 900;
/// A revealed call may be marked unresolvable only this long after horizon_ts (the worker's
/// resolver retries until then; apps/worker/src/resolver.ts RESOLVE_GRACE_SECS).
pub const UNRESOLVABLE_GRACE_SECS: i64 = 6 * 3600;

/// Rule registry, append-only (docs/HASHING.md section 4): an id is never reused, renumbered or
/// redefined. A new rule is a new id added here by a program upgrade, registered first by a dated
/// claim ledger addendum.
pub struct RuleSpec {
    pub id: u8,
    pub horizon_secs: i64,
    pub threshold_param: u32,
}
pub const RULES: [RuleSpec; 2] = [
    // LP_HOLD_1H: US cents; gross LP removal in the window must stay below USD 5,000.
    RuleSpec { id: 1, horizon_secs: 3600, threshold_param: 500_000 },
    // NO_CRASH_1H: basis points of the reference price (50%).
    RuleSpec { id: 2, horizon_secs: 3600, threshold_param: 5_000 },
];

pub fn rule_spec(id: u8) -> Option<&'static RuleSpec> {
    RULES.iter().find(|r| r.id == id)
}

/// Unresolvable reason codes (packages/core UNRESOLVABLE_REASON_CODES; docs/HASHING.md).
pub const REASON_GONE: u8 = 1;
pub const REASON_API: u8 = 2;
pub const REASON_INVALID: u8 = 3;
pub const REASON_NO_DATA: u8 = 4;

/// brier_e8 = (p_bps·10^4 − outcome·10^8)^2 / 10^8 = (p_bps − outcome·10^4)^2 exactly
/// (docs/HASHING.md section 8).
pub fn brier_e8(p_bps: u16, outcome: bool) -> u64 {
    let d = i64::from(p_bps) - if outcome { 10_000 } else { 0 };
    (d * d) as u64
}

/// call_id = first 8 bytes (LE u64) of sha256("tailcall/v1/call-id" || agent || pool || rule_id || t0 LE).
pub fn derive_call_id(agent: &Pubkey, pool: &[u8; 32], rule_id: u8, t0: i64) -> u64 {
    let h = hashv(&[CALL_ID_DOMAIN, agent.as_ref(), pool, &[rule_id], &t0.to_le_bytes()]).to_bytes();
    let mut b = [0u8; 8];
    b.copy_from_slice(&h[..8]);
    u64::from_le_bytes(b)
}

/// commitment = sha256("tailcall/v1/commit" || agent || call_id LE || canonical_call_bytes || salt).
pub fn commitment_of(agent: &Pubkey, call_id: u64, call_bytes: &[u8], salt: &[u8; 32]) -> [u8; 32] {
    hashv(&[COMMIT_DOMAIN, agent.as_ref(), &call_id.to_le_bytes(), call_bytes, salt]).to_bytes()
}

/// The fields of the canonical call bytes the program checks.
pub struct CallBytes {
    pub rule_id: u8,
    pub pool: [u8; 32],
    pub t0: i64,
    pub horizon_ts: i64,
    pub p_bps: u16,
    pub threshold_param: u32,
    pub claim_count: u8,
}

pub fn parse_call_bytes(b: &[u8]) -> Result<CallBytes> {
    require!(b.len() == CALL_BYTES_LEN, TailcallError::CallBytesLength);
    require!(b[0] == CALL_BYTES_VERSION, TailcallError::CallBytesVersion);
    let mut pool = [0u8; 32];
    pool.copy_from_slice(&b[2..34]);
    let i64_at = |o: usize| {
        let mut x = [0u8; 8];
        x.copy_from_slice(&b[o..o + 8]);
        i64::from_le_bytes(x)
    };
    let c = CallBytes {
        rule_id: b[1],
        pool,
        t0: i64_at(34),
        horizon_ts: i64_at(42),
        p_bps: u16::from_le_bytes([b[50], b[51]]),
        threshold_param: u32::from_le_bytes([b[52], b[53], b[54], b[55]]),
        claim_count: b[90],
    };
    require!(usize::from(c.claim_count) <= MAX_CLAIMS, TailcallError::CallBytesClaims);
    Ok(c)
}

#[program]
pub mod tailcall {
    use super::*;

    pub fn init_agent(ctx: Context<InitAgent>, name: String, resolver: Pubkey) -> Result<()> {
        require!(!name.is_empty() && name.len() <= MAX_NAME_LEN, TailcallError::NameLength);
        let a = &mut ctx.accounts.agent;
        a.authority = ctx.accounts.authority.key();
        a.resolver = resolver;
        a.name = name.clone();
        a.calls_committed = 0;
        a.calls_revealed = 0;
        a.calls_resolved = 0;
        a.calls_unresolvable = 0;
        a.brier_sum_e8 = 0;
        a.wins = 0;
        a.last_commit_slot = 0;
        a.bump = ctx.bumps.agent;
        emit!(AgentInitialized { agent: a.key(), authority: a.authority, resolver, name });
        Ok(())
    }

    /// `init` on the Call PDA: a second commit of the same call_id fails, so a retried send is a
    /// no-op. Chain time must be at or before t0 = horizon_ts − the rule's horizon (D28).
    pub fn commit_call(
        ctx: Context<CommitCall>,
        call_id: u64,
        commitment: [u8; 32],
        evidence_root: [u8; 32],
        evidence_count: u16,
        rule_id: u8,
        horizon_ts: i64,
    ) -> Result<()> {
        let spec = rule_spec(rule_id).ok_or(TailcallError::UnknownRule)?;
        let clock = Clock::get()?;
        let now = clock.unix_timestamp;
        let t0 = horizon_ts.checked_sub(spec.horizon_secs).ok_or(TailcallError::Overflow)?;
        require!(t0.rem_euclid(60) == 0, TailcallError::T0NotMinuteAligned);
        require!(now <= t0, TailcallError::CommitAfterT0);
        require!(t0 - now <= MAX_T0_LEAD_SECS, TailcallError::HorizonTooFar);

        let agent = &mut ctx.accounts.agent;
        let c = &mut ctx.accounts.call;
        c.agent = agent.key();
        c.call_id = call_id;
        c.commitment = commitment;
        c.evidence_root = evidence_root;
        c.evidence_count = evidence_count;
        c.rule_id = rule_id;
        c.t0 = t0;
        c.horizon_ts = horizon_ts;
        c.committed_ts = now;
        c.committed_slot = clock.slot;
        c.status = CallStatus::Committed;
        c.p_bps = 0;
        c.outcome = None;
        c.resolution_evidence_hash = [0u8; 32];
        c.reason_code = 0;
        c.revealed_ts = 0;
        c.final_ts = 0;
        c.bump = ctx.bumps.call;
        agent.calls_committed = agent.calls_committed.checked_add(1).ok_or(TailcallError::Overflow)?;
        agent.last_commit_slot = clock.slot;
        emit!(CallCommitted { agent: agent.key(), call_id, commitment, rule_id, t0, horizon_ts, committed_ts: now, committed_slot: clock.slot });
        Ok(())
    }

    /// Permissionless: anyone may relay the reveal, because the agent's key is inside the hash.
    pub fn reveal_call(ctx: Context<RevealCall>, call_id: u64, canonical_call_bytes: Vec<u8>, salt: [u8; 32], p_bps: u16) -> Result<()> {
        let agent = &mut ctx.accounts.agent;
        let c = &mut ctx.accounts.call;
        require!(c.status == CallStatus::Committed, TailcallError::NotCommitted);
        let b = parse_call_bytes(&canonical_call_bytes)?;
        require!(b.rule_id == c.rule_id, TailcallError::RuleMismatch);
        require!(b.t0 == c.t0 && b.horizon_ts == c.horizon_ts, TailcallError::WindowMismatch);
        require!(b.p_bps == p_bps, TailcallError::PMismatch);
        require!((P_BPS_MIN..=P_BPS_MAX).contains(&p_bps), TailcallError::POutOfRange);
        let spec = rule_spec(b.rule_id).ok_or(TailcallError::UnknownRule)?;
        require!(b.threshold_param == spec.threshold_param, TailcallError::ThresholdMismatch);
        require!(derive_call_id(&agent.authority, &b.pool, b.rule_id, b.t0) == call_id, TailcallError::CallIdMismatch);
        require!(commitment_of(&agent.authority, call_id, &canonical_call_bytes, &salt) == c.commitment, TailcallError::CommitmentMismatch);

        let now = Clock::get()?.unix_timestamp;
        c.status = CallStatus::Revealed;
        c.p_bps = p_bps;
        c.revealed_ts = now;
        agent.calls_revealed = agent.calls_revealed.checked_add(1).ok_or(TailcallError::Overflow)?;
        emit!(CallRevealed { agent: agent.key(), call_id, p_bps, pool: Pubkey::new_from_array(b.pool), revealed_ts: now });
        Ok(())
    }

    /// Resolver only, at or after horizon_ts, on a revealed call. Brier in integers.
    pub fn resolve_call(ctx: Context<ResolveCall>, call_id: u64, outcome: bool, resolution_evidence_hash: [u8; 32]) -> Result<()> {
        let agent = &mut ctx.accounts.agent;
        let c = &mut ctx.accounts.call;
        require!(c.status == CallStatus::Revealed, TailcallError::NotRevealed);
        let now = Clock::get()?.unix_timestamp;
        require!(now >= c.horizon_ts, TailcallError::BeforeHorizon);
        let b = brier_e8(c.p_bps, outcome);
        c.status = CallStatus::Resolved;
        c.outcome = Some(outcome);
        c.resolution_evidence_hash = resolution_evidence_hash;
        c.final_ts = now;
        agent.brier_sum_e8 = agent.brier_sum_e8.checked_add(u128::from(b)).ok_or(TailcallError::Overflow)?;
        agent.calls_resolved = agent.calls_resolved.checked_add(1).ok_or(TailcallError::Overflow)?;
        if outcome {
            agent.wins = agent.wins.checked_add(1).ok_or(TailcallError::Overflow)?;
        }
        emit!(CallResolved { agent: agent.key(), call_id, outcome, brier_e8: b, resolved_ts: now });
        Ok(())
    }

    /// Resolver only, on a revealed call, after horizon_ts + the grace period. Excluded from
    /// scoring and counted publicly in `calls_unresolvable`.
    pub fn mark_unresolvable(ctx: Context<ResolveCall>, call_id: u64, reason_code: u8) -> Result<()> {
        require!((REASON_GONE..=REASON_NO_DATA).contains(&reason_code), TailcallError::UnknownReason);
        let agent = &mut ctx.accounts.agent;
        let c = &mut ctx.accounts.call;
        require!(c.status == CallStatus::Revealed, TailcallError::NotRevealed);
        let now = Clock::get()?.unix_timestamp;
        require!(now >= c.horizon_ts.checked_add(UNRESOLVABLE_GRACE_SECS).ok_or(TailcallError::Overflow)?, TailcallError::BeforeGrace);
        c.status = CallStatus::Unresolvable;
        c.reason_code = reason_code;
        c.final_ts = now;
        agent.calls_unresolvable = agent.calls_unresolvable.checked_add(1).ok_or(TailcallError::Overflow)?;
        emit!(CallUnresolvable { agent: agent.key(), call_id, reason_code, marked_ts: now });
        Ok(())
    }
}

#[derive(Accounts)]
pub struct InitAgent<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(init, payer = authority, space = 8 + Agent::INIT_SPACE, seeds = [AGENT_SEED, authority.key().as_ref()], bump)]
    pub agent: Account<'info, Agent>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(call_id: u64)]
pub struct CommitCall<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    #[account(mut, seeds = [AGENT_SEED, authority.key().as_ref()], bump = agent.bump, has_one = authority)]
    pub agent: Account<'info, Agent>,
    #[account(init, payer = authority, space = 8 + Call::INIT_SPACE, seeds = [CALL_SEED, agent.key().as_ref(), &call_id.to_le_bytes()], bump)]
    pub call: Account<'info, Call>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(call_id: u64)]
pub struct RevealCall<'info> {
    /// Any fee payer may relay a reveal.
    pub relayer: Signer<'info>,
    #[account(mut, seeds = [AGENT_SEED, agent.authority.as_ref()], bump = agent.bump)]
    pub agent: Account<'info, Agent>,
    #[account(mut, seeds = [CALL_SEED, agent.key().as_ref(), &call_id.to_le_bytes()], bump = call.bump, has_one = agent)]
    pub call: Account<'info, Call>,
}

#[derive(Accounts)]
#[instruction(call_id: u64)]
pub struct ResolveCall<'info> {
    pub resolver: Signer<'info>,
    #[account(mut, seeds = [AGENT_SEED, agent.authority.as_ref()], bump = agent.bump, has_one = resolver @ TailcallError::NotResolver)]
    pub agent: Account<'info, Agent>,
    #[account(mut, seeds = [CALL_SEED, agent.key().as_ref(), &call_id.to_le_bytes()], bump = call.bump, has_one = agent)]
    pub call: Account<'info, Call>,
}

#[account]
#[derive(InitSpace)]
pub struct Agent {
    pub authority: Pubkey,
    pub resolver: Pubkey,
    #[max_len(32)]
    pub name: String,
    /// Completeness check (D18): calls_committed = number of Call accounts = calls in ledger/.
    pub calls_committed: u64,
    pub calls_revealed: u64,
    pub calls_resolved: u64,
    pub calls_unresolvable: u64,
    pub brier_sum_e8: u128,
    /// Resolved calls with outcome YES.
    pub wins: u64,
    pub last_commit_slot: u64,
    pub bump: u8,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug, InitSpace)]
pub enum CallStatus {
    Committed,
    Revealed,
    Resolved,
    Unresolvable,
}

#[account]
#[derive(InitSpace)]
pub struct Call {
    pub agent: Pubkey,
    pub call_id: u64,
    pub commitment: [u8; 32],
    /// Zeros in terms-safe mode.
    pub evidence_root: [u8; 32],
    pub evidence_count: u16,
    pub rule_id: u8,
    pub t0: i64,
    pub horizon_ts: i64,
    /// Chain time and slot of the commit.
    pub committed_ts: i64,
    pub committed_slot: u64,
    pub status: CallStatus,
    /// Set at reveal.
    pub p_bps: u16,
    pub outcome: Option<bool>,
    /// Zeros in terms-safe mode.
    pub resolution_evidence_hash: [u8; 32],
    /// 0 unless Unresolvable: 1 GONE, 2 API, 3 INVALID, 4 NO_DATA.
    pub reason_code: u8,
    pub revealed_ts: i64,
    /// Chain time of resolve_call or mark_unresolvable.
    pub final_ts: i64,
    pub bump: u8,
}

#[event]
pub struct AgentInitialized {
    pub agent: Pubkey,
    pub authority: Pubkey,
    pub resolver: Pubkey,
    pub name: String,
}

#[event]
pub struct CallCommitted {
    pub agent: Pubkey,
    pub call_id: u64,
    pub commitment: [u8; 32],
    pub rule_id: u8,
    pub t0: i64,
    pub horizon_ts: i64,
    pub committed_ts: i64,
    pub committed_slot: u64,
}

#[event]
pub struct CallRevealed {
    pub agent: Pubkey,
    pub call_id: u64,
    pub p_bps: u16,
    pub pool: Pubkey,
    pub revealed_ts: i64,
}

#[event]
pub struct CallResolved {
    pub agent: Pubkey,
    pub call_id: u64,
    pub outcome: bool,
    pub brier_e8: u64,
    pub resolved_ts: i64,
}

#[event]
pub struct CallUnresolvable {
    pub agent: Pubkey,
    pub call_id: u64,
    pub reason_code: u8,
    pub marked_ts: i64,
}

#[error_code]
pub enum TailcallError {
    #[msg("agent name must be 1 to 32 bytes")]
    NameLength,
    #[msg("unknown rule id")]
    UnknownRule,
    #[msg("t0 (horizon_ts minus the rule horizon) must be minute-aligned")]
    T0NotMinuteAligned,
    #[msg("chain time is past t0: a commit must land at or before t0 (D28)")]
    CommitAfterT0,
    #[msg("horizon_ts is beyond the allowed maximum")]
    HorizonTooFar,
    #[msg("call is not in the Committed state")]
    NotCommitted,
    #[msg("call is not in the Revealed state")]
    NotRevealed,
    #[msg("canonical call bytes must be 99 bytes")]
    CallBytesLength,
    #[msg("unsupported canonical call bytes version")]
    CallBytesVersion,
    #[msg("claim_count above 8")]
    CallBytesClaims,
    #[msg("rule id in the call bytes differs from the commit")]
    RuleMismatch,
    #[msg("t0 or horizon_ts in the call bytes differs from the commit")]
    WindowMismatch,
    #[msg("p_bps differs from the call bytes")]
    PMismatch,
    #[msg("p_bps outside 100..9900")]
    POutOfRange,
    #[msg("threshold_param is not the rule's registered value")]
    ThresholdMismatch,
    #[msg("call_id does not match the agent, pool, rule and t0")]
    CallIdMismatch,
    #[msg("revealed bytes and salt do not match the commitment")]
    CommitmentMismatch,
    #[msg("signer is not the agent's resolver")]
    NotResolver,
    #[msg("chain time is before horizon_ts")]
    BeforeHorizon,
    #[msg("the grace period after horizon_ts has not passed")]
    BeforeGrace,
    #[msg("unknown unresolvable reason code")]
    UnknownReason,
    #[msg("arithmetic overflow")]
    Overflow,
}
