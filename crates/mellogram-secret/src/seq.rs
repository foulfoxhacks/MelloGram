//! Sequence numbers for secret chats (core.telegram.org/api/end-to-end/seq_no).
//!
//! Raw counters count messages sent and processed; on the wire each is
//! `2·raw + x`, where the chat's creator uses x=1 for out and x=0 for in, and
//! the other participant the opposite, so the two directions never collide.

use std::collections::BTreeMap;

use crate::{Error, Result};

/// Most out-of-order messages held while waiting for a gap to fill.
pub const MAX_PENDING: usize = 1000;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SeqState {
    pub originator: bool,
    /// Messages we have sent (next out raw seq).
    pub out_raw: i32,
    /// Peer messages processed in order (C, as a raw count).
    pub in_raw: i32,
    /// Highest `in_seq_no` the peer has reported (must never decrease).
    pub peer_in_seq_no: i32,
    /// Out-of-order payloads by their out_seq_no, waiting for the gap to fill.
    pub pending: BTreeMap<i32, Vec<u8>>,
    /// The hole we asked the peer to resend (wire seq numbers), if any.
    pub resend_requested: Option<(i32, i32)>,
}

/// What to do with a received message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Verdict {
    /// Already processed: drop without looking at it.
    Duplicate,
    /// Next in order: process it now (then call [`SeqState::take_ready`]).
    InOrder,
    /// Ahead of a gap: queued. `resend` is the range to ask for, the first
    /// time this hole is seen.
    Queued { resend: Option<(i32, i32)> },
}

impl SeqState {
    pub fn new(originator: bool) -> Self {
        Self { originator, out_raw: 0, in_raw: 0, peer_in_seq_no: 0, pending: BTreeMap::new(), resend_requested: None }
    }

    fn out_x(&self) -> i32 {
        i32::from(self.originator)
    }
    fn in_x(&self) -> i32 {
        i32::from(!self.originator)
    }

    /// The (in_seq_no, out_seq_no) for the next message we send; advances.
    pub fn next_outgoing(&mut self) -> (i32, i32) {
        let out = 2 * self.out_raw + self.out_x();
        self.out_raw += 1;
        (self.current_in_seq_no(), out)
    }

    /// The in_seq_no we report: the out_seq_no of the next peer message we expect.
    pub fn current_in_seq_no(&self) -> i32 {
        2 * self.in_raw + self.in_x()
    }

    /// Checks a received header and decides what to do with it. Errors here
    /// are protocol violations: the spec says to abort the chat.
    pub fn classify(&mut self, in_seq_no: i32, out_seq_no: i32, payload: &[u8]) -> Result<Verdict> {
        // The peer's out uses our in parity; the peer's in uses our out parity.
        if in_seq_no < 0 || out_seq_no < 0 || in_seq_no % 2 != self.out_x() || out_seq_no % 2 != self.in_x() {
            return Err(Error::Protocol("sequence number with the wrong parity".into()));
        }
        // The peer cannot have received more of ours than we have sent.
        if in_seq_no > 2 * self.out_raw + self.out_x() {
            return Err(Error::Protocol("peer acknowledged messages that were never sent".into()));
        }
        let raw = (out_seq_no - self.in_x()) / 2;
        if raw < self.in_raw {
            return Ok(Verdict::Duplicate);
        }
        // in_seq_no must not go backwards (checked only for messages we use).
        if in_seq_no < self.peer_in_seq_no {
            return Err(Error::Protocol("in_seq_no went backwards".into()));
        }
        if raw == self.in_raw {
            self.peer_in_seq_no = in_seq_no;
            self.in_raw += 1;
            return Ok(Verdict::InOrder);
        }
        if self.pending.len() >= MAX_PENDING {
            return Err(Error::Protocol("too many messages missing".into()));
        }
        self.pending.entry(out_seq_no).or_insert_with(|| payload.to_vec());
        Ok(Verdict::Queued { resend: self.next_hole() })
    }

    /// The hole to ask the peer to resend, if messages are waiting behind one
    /// and it has not been asked for yet: from the out_seq_no expected next to
    /// the one before the first queued message.
    pub fn next_hole(&mut self) -> Option<(i32, i32)> {
        if self.resend_requested.is_some() {
            return None;
        }
        let first = *self.pending.keys().next()?;
        let range = (self.current_in_seq_no(), first - 2);
        self.resend_requested = Some(range);
        Some(range)
    }

    /// The next queued payload that is now in order, if any; advances.
    pub fn take_ready(&mut self) -> Option<Vec<u8>> {
        let want = self.current_in_seq_no();
        let payload = self.pending.remove(&want)?;
        self.in_raw += 1;
        if self.pending.is_empty() {
            self.resend_requested = None;
        } else if let Some((_, end)) = self.resend_requested {
            // The requested hole is filled; a later hole needs a new request.
            if self.current_in_seq_no() > end {
                self.resend_requested = None;
            }
        }
        Some(payload)
    }

    /// Whether every message up to now arrived (no holes waiting).
    pub fn gapless(&self) -> bool {
        self.pending.is_empty()
    }

    /// Validates a peer's resend request against what we sent: the range must
    /// be our parity, ordered, and already sent.
    pub fn check_resend(&self, start: i32, end: i32) -> Result<()> {
        let sent_up_to = 2 * (self.out_raw - 1) + self.out_x();
        if start % 2 != self.out_x() || end % 2 != self.out_x() || start > end || start < 0 || end > sent_up_to {
            return Err(Error::Protocol("resend request for messages that cannot be resent".into()));
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parity_per_role() {
        let mut creator = SeqState::new(true);
        let mut other = SeqState::new(false);
        assert_eq!(creator.next_outgoing(), (0, 1));
        assert_eq!(creator.next_outgoing(), (0, 3));
        assert_eq!(other.next_outgoing(), (1, 0));
        // The other side receives creator's out=1 then out=3.
        assert_eq!(other.classify(0, 1, b"a").unwrap(), Verdict::InOrder);
        assert_eq!(other.classify(0, 3, b"b").unwrap(), Verdict::InOrder);
        assert_eq!(other.next_outgoing(), (5, 2));
        // Creator receives the other side's out=0 (in=1) and out=2 (in=5).
        assert_eq!(creator.classify(1, 0, b"c").unwrap(), Verdict::InOrder);
        assert_eq!(creator.classify(5, 2, b"d").unwrap(), Verdict::InOrder);
        assert_eq!(creator.current_in_seq_no(), 4);
    }

    #[test]
    fn wrong_parity_and_impossible_acks_abort() {
        let mut s = SeqState::new(true);
        s.next_outgoing();
        assert!(s.classify(0, 1, b"").is_err()); // out must be even from the participant
        assert!(s.clone().classify(0, 0, b"").is_err()); // in must be odd
        assert!(s.clone().classify(5, 0, b"").is_err()); // acks 2 of ours, only 1 sent
        assert!(s.clone().classify(-1, 0, b"").is_err());
        assert_eq!(s.classify(3, 0, b"").unwrap(), Verdict::InOrder);
    }

    #[test]
    fn duplicates_are_dropped_and_replays_never_reprocessed() {
        let mut s = SeqState::new(false);
        assert_eq!(s.classify(0, 1, b"x").unwrap(), Verdict::InOrder);
        assert_eq!(s.classify(0, 1, b"x").unwrap(), Verdict::Duplicate);
        assert_eq!(s.classify(0, 3, b"y").unwrap(), Verdict::InOrder);
        assert_eq!(s.classify(0, 1, b"x").unwrap(), Verdict::Duplicate);
    }

    #[test]
    fn in_seq_no_must_not_decrease() {
        let mut s = SeqState::new(false);
        s.next_outgoing();
        s.next_outgoing();
        assert_eq!(s.classify(2, 1, b"").unwrap(), Verdict::InOrder);
        assert!(s.classify(0, 3, b"").is_err());
    }

    #[test]
    fn gap_queues_requests_once_and_drains_in_order() {
        let mut s = SeqState::new(false); // peer is creator: peer out odd
        assert_eq!(s.classify(0, 1, b"1").unwrap(), Verdict::InOrder);
        // 3 and 5 are lost; 7 arrives.
        assert_eq!(s.classify(0, 7, b"7").unwrap(), Verdict::Queued { resend: Some((3, 5)) });
        // 9 arrives: same hole, no second request.
        assert_eq!(s.classify(0, 9, b"9").unwrap(), Verdict::Queued { resend: None });
        assert!(s.take_ready().is_none());
        // Resent 3 and 5 arrive.
        assert_eq!(s.classify(0, 3, b"3").unwrap(), Verdict::InOrder);
        assert!(s.take_ready().is_none());
        assert_eq!(s.classify(0, 5, b"5").unwrap(), Verdict::InOrder);
        assert_eq!(s.take_ready().as_deref(), Some(&b"7"[..]));
        assert_eq!(s.take_ready().as_deref(), Some(&b"9"[..]));
        assert!(s.take_ready().is_none());
        assert!(s.gapless());
        assert_eq!(s.resend_requested, None);
        assert_eq!(s.current_in_seq_no(), 11);
        // The queued copy of 7 arriving again is a duplicate.
        assert_eq!(s.classify(0, 7, b"7").unwrap(), Verdict::Duplicate);
    }

    #[test]
    fn second_hole_after_the_first_gets_its_own_request() {
        let mut s = SeqState::new(false);
        assert_eq!(s.classify(0, 5, b"5").unwrap(), Verdict::Queued { resend: Some((1, 3)) });
        assert_eq!(s.classify(0, 11, b"11").unwrap(), Verdict::Queued { resend: None });
        s.classify(0, 1, b"1").unwrap();
        s.classify(0, 3, b"3").unwrap();
        assert_eq!(s.take_ready().as_deref(), Some(&b"5"[..]));
        assert!(s.take_ready().is_none());
        assert_eq!(s.resend_requested, None);
        // The remaining 7..9 hole is asked for right away, once.
        assert_eq!(s.next_hole(), Some((7, 9)));
        assert_eq!(s.classify(0, 13, b"13").unwrap(), Verdict::Queued { resend: None });
    }

    #[test]
    fn resend_requests_are_validated() {
        let mut s = SeqState::new(true); // out odd
        for _ in 0..4 {
            s.next_outgoing();
        } // sent 1,3,5,7
        assert!(s.check_resend(3, 5).is_ok());
        assert!(s.check_resend(1, 7).is_ok());
        assert!(s.check_resend(1, 9).is_err());
        assert!(s.check_resend(2, 4).is_err());
        assert!(s.check_resend(5, 3).is_err());
    }

    #[test]
    fn pending_is_bounded() {
        let mut s = SeqState::new(false);
        for i in 0..MAX_PENDING as i32 {
            s.classify(0, 3 + 2 * i, b"").unwrap();
        }
        assert!(s.classify(0, 3 + 2 * MAX_PENDING as i32, b"").is_err());
    }
}
