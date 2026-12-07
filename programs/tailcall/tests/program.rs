// Program tests on LiteSVM (an in-process Solana validator): every case of build prompt section 8,
// plus the D28 commit-time check, the registered threshold, call_id binding, counters and events.
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use anchor_lang::solana_program::{clock::Clock, instruction::Instruction, pubkey::Pubkey, system_program};
use litesvm::LiteSVM;
use solana_keypair::Keypair;
use solana_message::{Message, VersionedMessage};
use solana_signer::Signer;
use solana_transaction::versioned::VersionedTransaction;
use tailcall::{brier_e8, commitment_of, derive_call_id, Agent, Call, CallStatus, TailcallError};

const SO: &[u8] = include_bytes!("../../../target/deploy/tailcall.so");
/// Minute-aligned chain time the tests start from.
const NOW: i64 = 1_796_396_100;
const H: i64 = 3600;

struct Env {
    svm: LiteSVM,
}

struct Who {
    kp: Keypair,
    agent: Pubkey,
}

fn agent_pda(authority: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[b"agent", authority.as_ref()], &tailcall::ID).0
}
fn call_pda(agent: &Pubkey, call_id: u64) -> Pubkey {
    Pubkey::find_program_address(&[b"call", agent.as_ref(), &call_id.to_le_bytes()], &tailcall::ID).0
}

/// Canonical call bytes (docs/HASHING.md section 4), built independently of the program.
struct CallSpec {
    rule_id: u8,
    pool: [u8; 32],
    t0: i64,
    p_bps: u16,
    threshold: u32,
}
fn call_bytes(c: &CallSpec) -> Vec<u8> {
    let mut b = vec![1u8, c.rule_id];
    b.extend_from_slice(&c.pool);
    b.extend_from_slice(&c.t0.to_le_bytes());
    b.extend_from_slice(&(c.t0 + H).to_le_bytes());
    b.extend_from_slice(&c.p_bps.to_le_bytes());
    b.extend_from_slice(&c.threshold.to_le_bytes());
    b.extend_from_slice(&[7u8; 32]); // model_id_hash
    b.extend_from_slice(&1023u16.to_le_bytes()); // gate_bits
    b.push(2);
    b.extend_from_slice(&[1, 4, 0, 0, 0, 0, 0, 0]);
    assert_eq!(b.len(), 99);
    b
}
fn lp(pool: u8, t0: i64, p: u16) -> CallSpec {
    CallSpec { rule_id: 1, pool: [pool; 32], t0, p_bps: p, threshold: 500_000 }
}

fn code(e: TailcallError) -> u32 {
    u32::from(e)
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        svm.add_program(tailcall::ID, SO).unwrap();
        let mut e = Env { svm };
        e.set_time(NOW);
        e
    }
    fn set_time(&mut self, t: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = t;
        c.slot += 1;
        self.svm.set_sysvar(&c);
        self.svm.expire_blockhash();
    }
    fn funded(&mut self) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        k
    }
    fn send(&mut self, ix: Instruction, signers: &[&Keypair]) -> Result<Vec<String>, (u32, Vec<String>)> {
        self.svm.expire_blockhash();
        let msg = Message::new_with_blockhash(&[ix], Some(&signers[0].pubkey()), &self.svm.latest_blockhash());
        let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).unwrap();
        match self.svm.send_transaction(tx) {
            Ok(m) => Ok(m.logs),
            Err(f) => {
                let s = format!("{:?}", f.err);
                // Custom(n) for program errors; anything else (for example "account already in use") maps to 0.
                let n = s.split("Custom(").nth(1).and_then(|x| x.split(')').next()).and_then(|x| x.parse().ok()).unwrap_or(0);
                Err((n, f.meta.logs))
            }
        }
    }
    fn init_agent(&mut self, resolver: &Pubkey) -> Who {
        let kp = self.funded();
        let agent = agent_pda(&kp.pubkey());
        let ix = Instruction::new_with_bytes(
            tailcall::ID,
            &tailcall::instruction::InitAgent { name: "tailcall-test".into(), resolver: *resolver }.data(),
            tailcall::accounts::InitAgent { authority: kp.pubkey(), agent, system_program: system_program::ID }.to_account_metas(None),
        );
        self.send(ix, &[&kp]).unwrap();
        Who { kp, agent }
    }
    fn commit_raw(&mut self, w: &Who, call_id: u64, commitment: [u8; 32], rule_id: u8, horizon_ts: i64) -> Result<Vec<String>, (u32, Vec<String>)> {
        let ix = Instruction::new_with_bytes(
            tailcall::ID,
            &tailcall::instruction::CommitCall { call_id, commitment, evidence_root: [0; 32], evidence_count: 0, rule_id, horizon_ts }.data(),
            tailcall::accounts::CommitCall { authority: w.kp.pubkey(), agent: w.agent, call: call_pda(&w.agent, call_id), system_program: system_program::ID }.to_account_metas(None),
        );
        self.send(ix, &[&w.kp])
    }
    /// Commits `c` for agent `w` with the salt; returns (call_id, bytes).
    fn commit(&mut self, w: &Who, c: &CallSpec, salt: [u8; 32]) -> (u64, Vec<u8>) {
        let id = derive_call_id(&w.kp.pubkey(), &c.pool, c.rule_id, c.t0);
        let b = call_bytes(c);
        let cm = commitment_of(&w.kp.pubkey(), id, &b, &salt);
        self.commit_raw(w, id, cm, c.rule_id, c.t0 + H).unwrap();
        (id, b)
    }
    fn reveal(&mut self, relayer: &Keypair, w: &Who, id: u64, b: &[u8], salt: [u8; 32], p: u16) -> Result<Vec<String>, (u32, Vec<String>)> {
        let ix = Instruction::new_with_bytes(
            tailcall::ID,
            &tailcall::instruction::RevealCall { call_id: id, canonical_call_bytes: b.to_vec(), salt, p_bps: p }.data(),
            tailcall::accounts::RevealCall { relayer: relayer.pubkey(), agent: w.agent, call: call_pda(&w.agent, id) }.to_account_metas(None),
        );
        self.send(ix, &[relayer])
    }
    fn resolve(&mut self, signer: &Keypair, w: &Who, id: u64, outcome: bool) -> Result<Vec<String>, (u32, Vec<String>)> {
        let ix = Instruction::new_with_bytes(
            tailcall::ID,
            &tailcall::instruction::ResolveCall { call_id: id, outcome, resolution_evidence_hash: [0; 32] }.data(),
            tailcall::accounts::ResolveCall { resolver: signer.pubkey(), agent: w.agent, call: call_pda(&w.agent, id) }.to_account_metas(None),
        );
        self.send(ix, &[signer])
    }
    fn unresolvable(&mut self, signer: &Keypair, w: &Who, id: u64, reason: u8) -> Result<Vec<String>, (u32, Vec<String>)> {
        let ix = Instruction::new_with_bytes(
            tailcall::ID,
            &tailcall::instruction::MarkUnresolvable { call_id: id, reason_code: reason }.data(),
            tailcall::accounts::ResolveCall { resolver: signer.pubkey(), agent: w.agent, call: call_pda(&w.agent, id) }.to_account_metas(None),
        );
        self.send(ix, &[signer])
    }
    fn call(&self, w: &Who, id: u64) -> Call {
        let a = self.svm.get_account(&call_pda(&w.agent, id)).unwrap();
        Call::try_deserialize(&mut &a.data[..]).unwrap()
    }
    fn agent(&self, w: &Who) -> Agent {
        let a = self.svm.get_account(&w.agent).unwrap();
        Agent::try_deserialize(&mut &a.data[..]).unwrap()
    }
}

/// t0 the worker would pick: the first minute boundary at least 180 s after NOW.
const T0: i64 = NOW + 180;
const SALT: [u8; 32] = [9; 32];

fn setup() -> (Env, Who, Keypair) {
    let mut e = Env::new();
    let resolver = e.funded();
    let w = e.init_agent(&resolver.pubkey());
    (e, w, resolver)
}

#[test]
fn happy_path_commit_reveal_resolve_with_counters_and_events() {
    let (mut e, w, resolver) = setup();
    let (id, b) = e.commit(&w, &lp(2, T0, 8200), SALT);
    let c = e.call(&w, id);
    assert_eq!((c.status, c.rule_id, c.t0, c.horizon_ts, c.committed_ts), (CallStatus::Committed, 1, T0, T0 + H, NOW));
    assert_eq!((c.evidence_root, c.evidence_count), ([0; 32], 0));
    assert_eq!(e.agent(&w).calls_committed, 1);
    // Permissionless relay: a third party reveals.
    let relayer = e.funded();
    let logs = e.reveal(&relayer, &w, id, &b, SALT, 8200).unwrap();
    assert!(logs.iter().any(|l| l.starts_with("Program data:")), "reveal emits an event");
    assert_eq!((e.call(&w, id).status, e.call(&w, id).p_bps), (CallStatus::Revealed, 8200));
    e.set_time(T0 + H);
    e.resolve(&resolver, &w, id, true).unwrap();
    let c = e.call(&w, id);
    assert_eq!((c.status, c.outcome), (CallStatus::Resolved, Some(true)));
    let a = e.agent(&w);
    assert_eq!((a.calls_committed, a.calls_revealed, a.calls_resolved, a.wins, a.brier_sum_e8), (1, 1, 1, 1, 3_240_000));
}

#[test]
fn hash_mismatch_is_rejected() {
    let (mut e, w, _) = setup();
    let (id, mut b) = e.commit(&w, &lp(2, T0, 8200), SALT);
    b[88] ^= 1; // flip a gate bit: same call_id, different bytes
    assert_eq!(e.reveal(&w.kp, &w, id, &b, SALT, 8200).unwrap_err().0, code(TailcallError::CommitmentMismatch));
}

#[test]
fn wrong_salt_is_rejected() {
    let (mut e, w, _) = setup();
    let (id, b) = e.commit(&w, &lp(2, T0, 8200), SALT);
    assert_eq!(e.reveal(&w.kp, &w, id, &b, [8; 32], 8200).unwrap_err().0, code(TailcallError::CommitmentMismatch));
}

#[test]
fn copy_attack_agent_b_can_never_reveal_agent_a_commitment() {
    let (mut e, a, resolver) = setup();
    let b_agent = e.init_agent(&resolver.pubkey());
    let spec = lp(2, T0, 8200);
    let id_a = derive_call_id(&a.kp.pubkey(), &spec.pool, 1, T0);
    let bytes = call_bytes(&spec);
    let cm_a = commitment_of(&a.kp.pubkey(), id_a, &bytes, &SALT);
    e.commit_raw(&a, id_a, cm_a, 1, T0 + H).unwrap();
    // B copies A's commitment under the same call_id (its own PDA) and under its own derived id.
    e.commit_raw(&b_agent, id_a, cm_a, 1, T0 + H).unwrap();
    let id_b = derive_call_id(&b_agent.kp.pubkey(), &spec.pool, 1, T0);
    e.commit_raw(&b_agent, id_b, cm_a, 1, T0 + H).unwrap();
    // With A's preimage, B's reveal fails either at the call_id binding or at the hash.
    assert_eq!(e.reveal(&b_agent.kp, &b_agent, id_a, &bytes, SALT, 8200).unwrap_err().0, code(TailcallError::CallIdMismatch));
    assert_eq!(e.reveal(&b_agent.kp, &b_agent, id_b, &bytes, SALT, 8200).unwrap_err().0, code(TailcallError::CommitmentMismatch));
    // A's own reveal still works.
    e.reveal(&a.kp, &a, id_a, &bytes, SALT, 8200).unwrap();
}

#[test]
fn double_commit_of_the_same_call_id_fails_and_changes_nothing() {
    let (mut e, w, _) = setup();
    let spec = lp(2, T0, 8200);
    let (id, _) = e.commit(&w, &spec, SALT);
    let before = e.call(&w, id).commitment;
    let err = e.commit_raw(&w, id, [5; 32], 1, T0 + H).unwrap_err();
    assert!(err.1.iter().any(|l| l.contains("already in use")), "init refuses an existing PDA: {:?}", err.1);
    assert_eq!(e.call(&w, id).commitment, before);
    assert_eq!(e.agent(&w).calls_committed, 1);
}

#[test]
fn commit_timing_d28_past_horizon_late_t0_far_horizon_unaligned_unknown_rule() {
    let (mut e, w, _) = setup();
    // A horizon in the past.
    assert_eq!(e.commit_raw(&w, 1, [1; 32], 1, NOW - 60).unwrap_err().0, code(TailcallError::CommitAfterT0));
    // t0 one minute in the past (the window has opened): refused, never sealed late.
    assert_eq!(e.commit_raw(&w, 2, [1; 32], 1, NOW - 60 + H).unwrap_err().0, code(TailcallError::CommitAfterT0));
    // Exactly at t0 is allowed (committed_ts <= t0).
    let t0_now = NOW; // NOW is minute-aligned
    e.commit_raw(&w, 3, [1; 32], 1, t0_now + H).unwrap();
    // One second after t0 is refused.
    e.set_time(NOW + 60 + 1);
    assert_eq!(e.commit_raw(&w, 4, [1; 32], 1, NOW + 60 + H).unwrap_err().0, code(TailcallError::CommitAfterT0));
    e.set_time(NOW);
    // t0 beyond the 15-minute maximum lead.
    assert_eq!(e.commit_raw(&w, 5, [1; 32], 1, NOW + 960 + H).unwrap_err().0, code(TailcallError::HorizonTooFar));
    e.commit_raw(&w, 6, [1; 32], 1, NOW + 900 + H).unwrap();
    // t0 not minute-aligned; unknown rule id (registry is append-only: only 1 and 2 exist).
    assert_eq!(e.commit_raw(&w, 7, [1; 32], 1, T0 + 30 + H).unwrap_err().0, code(TailcallError::T0NotMinuteAligned));
    assert_eq!(e.commit_raw(&w, 8, [1; 32], 3, T0 + H).unwrap_err().0, code(TailcallError::UnknownRule));
    assert_eq!(e.commit_raw(&w, 9, [1; 32], 0, T0 + H).unwrap_err().0, code(TailcallError::UnknownRule));
    assert_eq!(e.agent(&w).calls_committed, 2);
}

#[test]
fn reveal_checks_threshold_window_p_and_double_reveal() {
    let (mut e, w, _) = setup();
    // Bytes carrying a threshold other than the registered one: committed, but never revealable.
    let bad = CallSpec { threshold: 250_000, ..lp(3, T0, 7000) };
    let (id, b) = e.commit(&w, &bad, SALT);
    assert_eq!(e.reveal(&w.kp, &w, id, &b, SALT, 7000).unwrap_err().0, code(TailcallError::ThresholdMismatch));
    // NO_CRASH with its own registered threshold reveals; p must match the bytes; no double reveal.
    let nc = CallSpec { rule_id: 2, pool: [4; 32], t0: T0, p_bps: 9100, threshold: 5000 };
    let (id2, b2) = e.commit(&w, &nc, SALT);
    assert_eq!(e.reveal(&w.kp, &w, id2, &b2, SALT, 9000).unwrap_err().0, code(TailcallError::PMismatch));
    assert_eq!(e.reveal(&w.kp, &w, id2, &b2[..98], SALT, 9100).unwrap_err().0, code(TailcallError::CallBytesLength));
    e.reveal(&w.kp, &w, id2, &b2, SALT, 9100).unwrap();
    assert_eq!(e.reveal(&w.kp, &w, id2, &b2, SALT, 9100).unwrap_err().0, code(TailcallError::NotCommitted));
}

#[test]
fn resolve_before_reveal_before_horizon_by_non_resolver_and_reveal_after_resolve() {
    let (mut e, w, resolver) = setup();
    let (id, b) = e.commit(&w, &lp(2, T0, 8200), SALT);
    e.set_time(T0 + H);
    assert_eq!(e.resolve(&resolver, &w, id, true).unwrap_err().0, code(TailcallError::NotRevealed));
    e.set_time(NOW);
    e.reveal(&w.kp, &w, id, &b, SALT, 8200).unwrap();
    e.set_time(T0 + H - 1);
    assert_eq!(e.resolve(&resolver, &w, id, true).unwrap_err().0, code(TailcallError::BeforeHorizon));
    e.set_time(T0 + H);
    // Neither the agent's own key nor a stranger may resolve.
    assert_eq!(e.resolve(&w.kp, &w, id, true).unwrap_err().0, code(TailcallError::NotResolver));
    let stranger = e.funded();
    assert_eq!(e.resolve(&stranger, &w, id, false).unwrap_err().0, code(TailcallError::NotResolver));
    e.resolve(&resolver, &w, id, false).unwrap();
    assert_eq!(e.reveal(&w.kp, &w, id, &b, SALT, 8200).unwrap_err().0, code(TailcallError::NotCommitted));
    assert_eq!(e.resolve(&resolver, &w, id, true).unwrap_err().0, code(TailcallError::NotRevealed));
    assert_eq!(e.agent(&w).brier_sum_e8, 67_240_000);
}

#[test]
fn mark_unresolvable_then_resolve_fails_and_is_counted() {
    let (mut e, w, resolver) = setup();
    let (id, b) = e.commit(&w, &lp(2, T0, 6000), SALT);
    e.set_time(T0 + H + 6 * 3600);
    // Only a revealed call may be marked: an unrevealed one stays visible as Committed.
    assert_eq!(e.unresolvable(&resolver, &w, id, 2).unwrap_err().0, code(TailcallError::NotRevealed));
    e.reveal(&w.kp, &w, id, &b, SALT, 6000).unwrap();
    e.set_time(T0 + H + 6 * 3600 - 1);
    assert_eq!(e.unresolvable(&resolver, &w, id, 2).unwrap_err().0, code(TailcallError::BeforeGrace));
    e.set_time(T0 + H + 6 * 3600);
    assert_eq!(e.unresolvable(&resolver, &w, id, 0).unwrap_err().0, code(TailcallError::UnknownReason));
    assert_eq!(e.unresolvable(&resolver, &w, id, 5).unwrap_err().0, code(TailcallError::UnknownReason));
    assert_eq!(e.unresolvable(&w.kp, &w, id, 2).unwrap_err().0, code(TailcallError::NotResolver));
    e.unresolvable(&resolver, &w, id, 4).unwrap();
    let c = e.call(&w, id);
    assert_eq!((c.status, c.reason_code, c.outcome), (CallStatus::Unresolvable, 4, None));
    assert_eq!(e.resolve(&resolver, &w, id, true).unwrap_err().0, code(TailcallError::NotRevealed));
    let a = e.agent(&w);
    assert_eq!((a.calls_unresolvable, a.calls_resolved, a.brier_sum_e8), (1, 0, 0));
}

#[test]
fn pda_seeds_do_not_collide() {
    let (mut e, a, resolver) = setup();
    let b = e.init_agent(&resolver.pubkey());
    assert_ne!(agent_pda(&a.kp.pubkey()), call_pda(&a.agent, 0));
    assert_ne!(call_pda(&a.agent, 7), call_pda(&b.agent, 7));
    assert_ne!(call_pda(&a.agent, 7), call_pda(&a.agent, 8));
    // Same call_id under two agents: two independent accounts.
    e.commit_raw(&a, 7, [1; 32], 1, T0 + H).unwrap();
    e.commit_raw(&b, 7, [2; 32], 1, T0 + H).unwrap();
    assert_eq!((e.call(&a, 7).commitment, e.call(&b, 7).commitment), ([1; 32], [2; 32]));
    // An Agent account passed where a Call is expected is refused (seeds and discriminator).
    let ix = Instruction::new_with_bytes(
        tailcall::ID,
        &tailcall::instruction::RevealCall { call_id: 7, canonical_call_bytes: vec![0; 99], salt: SALT, p_bps: 5000 }.data(),
        tailcall::accounts::RevealCall { relayer: a.kp.pubkey(), agent: a.agent, call: b.agent }.to_account_metas(None),
    );
    assert!(e.send(ix, &[&a.kp]).is_err());
}

#[test]
fn brier_fixed_point_matches_reference_vectors_and_accumulates_on_chain() {
    // docs/HASHING.md section 9 vectors.
    assert_eq!(brier_e8(8200, true), 3_240_000);
    assert_eq!(brier_e8(8200, false), 67_240_000);
    assert_eq!(brier_e8(100, true), 98_010_000);
    assert_eq!(brier_e8(5000, false), 25_000_000);
    // The prompt's formula, (p·10^4 − o·10^8)^2 / 10^8, for every p in range: exact equality.
    for p in 100u16..=9900 {
        for o in [false, true] {
            let num = (i128::from(p) * 10_000 - if o { 100_000_000 } else { 0 }).pow(2);
            assert_eq!(num % 100_000_000, 0);
            assert_eq!(i128::from(brier_e8(p, o)), num / 100_000_000);
        }
    }
    let (mut e, w, resolver) = setup();
    let mut ids = vec![];
    for (i, (p, _)) in [(8200u16, true), (100, true), (5000, false)].iter().enumerate() {
        ids.push(e.commit(&w, &lp(10 + i as u8, T0, *p), SALT));
    }
    for ((id, b), p) in ids.iter().zip([8200u16, 100, 5000]) {
        e.reveal(&w.kp, &w, *id, b, SALT, p).unwrap();
    }
    e.set_time(T0 + H);
    for ((id, _), o) in ids.iter().zip([true, true, false]) {
        e.resolve(&resolver, &w, *id, o).unwrap();
    }
    let a = e.agent(&w);
    assert_eq!((a.brier_sum_e8, a.wins, a.calls_resolved), (3_240_000 + 98_010_000 + 25_000_000, 2, 3));
}

#[test]
fn hashing_matches_the_published_vectors() {
    // docs/HASHING.md section 9: agent 0x01, pool 0x02, t0 1796396400, rule 1.
    let agent = Pubkey::new_from_array([1; 32]);
    let id = derive_call_id(&agent, &[2; 32], 1, 1_796_396_400);
    assert_eq!(id, 11_814_523_718_063_777_106);
    let hex = |s: &str| (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect::<Vec<u8>>();
    let bytes = hex("0101020202020202020202020202020202020202020202020202020202020202020270d5126b0000000080e3126b00000000082020a10700d8f22105bc47a7049438bc83bb6208110770eb4204ffd213352d0fd9d003fb7cff03030119290000000000");
    let mut salt = [0u8; 32];
    salt.copy_from_slice(&hex("93fae9d574360e7a174d42e986bfde12df1d87bd85bc42898799941f11b22f85"));
    assert_eq!(commitment_of(&agent, id, &bytes, &salt).to_vec(), hex("8311973e0e481dc68e66b860e8707e45ddc2889e208563363ddd55bc366a4d6d"));
    let parsed = tailcall::parse_call_bytes(&bytes).unwrap();
    assert_eq!((parsed.rule_id, parsed.t0, parsed.horizon_ts, parsed.p_bps, parsed.threshold_param, parsed.claim_count), (1, 1_796_396_400, 1_796_400_000, 8200, 500_000, 3));
    // D80: claim ids 1, 25, 41 (reserve_usd, mint_authority, lp_1h_removed_usd) at bytes 91-93.
    assert_eq!(&bytes[90..99], &[3, 1, 25, 41, 0, 0, 0, 0, 0]);
}
