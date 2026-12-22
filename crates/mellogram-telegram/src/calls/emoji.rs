//! The four-emoji key visualisation shown during a call. Both sides hash the
//! shared key with the caller's `g_a` (SHA256(key || g_a)), read four 64-bit
//! big-endian numbers from the digest and pick each emoji from a fixed table
//! of 333, so matching emoji mean matching keys.
//!
//! The table is data, not code: it has to be exactly the one official clients
//! use or the emoji would not match theirs. Its order is taken from TDLib
//! (td/telegram/misc.cpp, Boost Software License 1.0).

use sha2::{Digest as _, Sha256};

pub const EMOJI: [&str; 333] = [
    "\u{1F609}", "\u{1F60D}", "\u{1F61B}", "\u{1F62D}", "\u{1F631}", "\u{1F621}", "\u{1F60E}", "\u{1F634}",
    "\u{1F635}", "\u{1F608}", "\u{1F62C}", "\u{1F607}", "\u{1F60F}", "\u{1F46E}", "\u{1F477}", "\u{1F482}",
    "\u{1F476}", "\u{1F468}", "\u{1F469}", "\u{1F474}", "\u{1F475}", "\u{1F63B}", "\u{1F63D}", "\u{1F640}",
    "\u{1F47A}", "\u{1F648}", "\u{1F649}", "\u{1F64A}", "\u{1F480}", "\u{1F47D}", "\u{1F4A9}", "\u{1F525}",
    "\u{1F4A5}", "\u{1F4A4}", "\u{1F442}", "\u{1F440}", "\u{1F443}", "\u{1F445}", "\u{1F444}", "\u{1F44D}",
    "\u{1F44E}", "\u{1F44C}", "\u{1F44A}", "\u{270C}", "\u{270B}", "\u{1F450}", "\u{1F446}", "\u{1F447}",
    "\u{1F449}", "\u{1F448}", "\u{1F64F}", "\u{1F44F}", "\u{1F4AA}", "\u{1F6B6}", "\u{1F3C3}", "\u{1F483}",
    "\u{1F46B}", "\u{1F46A}", "\u{1F46C}", "\u{1F46D}", "\u{1F485}", "\u{1F3A9}", "\u{1F451}", "\u{1F452}",
    "\u{1F45F}", "\u{1F45E}", "\u{1F460}", "\u{1F455}", "\u{1F457}", "\u{1F456}", "\u{1F459}", "\u{1F45C}",
    "\u{1F453}", "\u{1F380}", "\u{1F484}", "\u{1F49B}", "\u{1F499}", "\u{1F49C}", "\u{1F49A}", "\u{1F48D}",
    "\u{1F48E}", "\u{1F436}", "\u{1F43A}", "\u{1F431}", "\u{1F42D}", "\u{1F439}", "\u{1F430}", "\u{1F438}",
    "\u{1F42F}", "\u{1F428}", "\u{1F43B}", "\u{1F437}", "\u{1F42E}", "\u{1F417}", "\u{1F434}", "\u{1F411}",
    "\u{1F418}", "\u{1F43C}", "\u{1F427}", "\u{1F425}", "\u{1F414}", "\u{1F40D}", "\u{1F422}", "\u{1F41B}",
    "\u{1F41D}", "\u{1F41C}", "\u{1F41E}", "\u{1F40C}", "\u{1F419}", "\u{1F41A}", "\u{1F41F}", "\u{1F42C}",
    "\u{1F40B}", "\u{1F410}", "\u{1F40A}", "\u{1F42B}", "\u{1F340}", "\u{1F339}", "\u{1F33B}", "\u{1F341}",
    "\u{1F33E}", "\u{1F344}", "\u{1F335}", "\u{1F334}", "\u{1F333}", "\u{1F31E}", "\u{1F31A}", "\u{1F319}",
    "\u{1F30E}", "\u{1F30B}", "\u{26A1}", "\u{2614}", "\u{2744}", "\u{26C4}", "\u{1F300}", "\u{1F308}",
    "\u{1F30A}", "\u{1F393}", "\u{1F386}", "\u{1F383}", "\u{1F47B}", "\u{1F385}", "\u{1F384}", "\u{1F381}",
    "\u{1F388}", "\u{1F52E}", "\u{1F3A5}", "\u{1F4F7}", "\u{1F4BF}", "\u{1F4BB}", "\u{260E}", "\u{1F4E1}",
    "\u{1F4FA}", "\u{1F4FB}", "\u{1F509}", "\u{1F514}", "\u{23F3}", "\u{23F0}", "\u{231A}", "\u{1F512}",
    "\u{1F511}", "\u{1F50E}", "\u{1F4A1}", "\u{1F526}", "\u{1F50C}", "\u{1F50B}", "\u{1F6BF}", "\u{1F6BD}",
    "\u{1F527}", "\u{1F528}", "\u{1F6AA}", "\u{1F6AC}", "\u{1F4A3}", "\u{1F52B}", "\u{1F52A}", "\u{1F48A}",
    "\u{1F489}", "\u{1F4B0}", "\u{1F4B5}", "\u{1F4B3}", "\u{2709}", "\u{1F4EB}", "\u{1F4E6}", "\u{1F4C5}",
    "\u{1F4C1}", "\u{2702}", "\u{1F4CC}", "\u{1F4CE}", "\u{2712}", "\u{270F}", "\u{1F4D0}", "\u{1F4DA}",
    "\u{1F52C}", "\u{1F52D}", "\u{1F3A8}", "\u{1F3AC}", "\u{1F3A4}", "\u{1F3A7}", "\u{1F3B5}", "\u{1F3B9}",
    "\u{1F3BB}", "\u{1F3BA}", "\u{1F3B8}", "\u{1F47E}", "\u{1F3AE}", "\u{1F0CF}", "\u{1F3B2}", "\u{1F3AF}",
    "\u{1F3C8}", "\u{1F3C0}", "\u{26BD}", "\u{26BE}", "\u{1F3BE}", "\u{1F3B1}", "\u{1F3C9}", "\u{1F3B3}",
    "\u{1F3C1}", "\u{1F3C7}", "\u{1F3C6}", "\u{1F3CA}", "\u{1F3C4}", "\u{2615}", "\u{1F37C}", "\u{1F37A}",
    "\u{1F377}", "\u{1F374}", "\u{1F355}", "\u{1F354}", "\u{1F35F}", "\u{1F357}", "\u{1F371}", "\u{1F35A}",
    "\u{1F35C}", "\u{1F361}", "\u{1F373}", "\u{1F35E}", "\u{1F369}", "\u{1F366}", "\u{1F382}", "\u{1F370}",
    "\u{1F36A}", "\u{1F36B}", "\u{1F36D}", "\u{1F36F}", "\u{1F34E}", "\u{1F34F}", "\u{1F34A}", "\u{1F34B}",
    "\u{1F352}", "\u{1F347}", "\u{1F349}", "\u{1F353}", "\u{1F351}", "\u{1F34C}", "\u{1F350}", "\u{1F34D}",
    "\u{1F346}", "\u{1F345}", "\u{1F33D}", "\u{1F3E1}", "\u{1F3E5}", "\u{1F3E6}", "\u{26EA}", "\u{1F3F0}",
    "\u{26FA}", "\u{1F3ED}", "\u{1F5FB}", "\u{1F5FD}", "\u{1F3A0}", "\u{1F3A1}", "\u{26F2}", "\u{1F3A2}",
    "\u{1F6A2}", "\u{1F6A4}", "\u{2693}", "\u{1F680}", "\u{2708}", "\u{1F681}", "\u{1F682}", "\u{1F68B}",
    "\u{1F68E}", "\u{1F68C}", "\u{1F699}", "\u{1F697}", "\u{1F695}", "\u{1F69B}", "\u{1F6A8}", "\u{1F694}",
    "\u{1F692}", "\u{1F691}", "\u{1F6B2}", "\u{1F6A0}", "\u{1F69C}", "\u{1F6A6}", "\u{26A0}", "\u{1F6A7}",
    "\u{26FD}", "\u{1F3B0}", "\u{1F5FF}", "\u{1F3AA}", "\u{1F3AD}", "\u{1F1EF}\u{1F1F5}", "\u{1F1F0}\u{1F1F7}", "\u{1F1E9}\u{1F1EA}",
    "\u{1F1E8}\u{1F1F3}", "\u{1F1FA}\u{1F1F8}", "\u{1F1EB}\u{1F1F7}", "\u{1F1EA}\u{1F1F8}", "\u{1F1EE}\u{1F1F9}", "\u{1F1F7}\u{1F1FA}", "\u{1F1EC}\u{1F1E7}", "\u{31}\u{20E3}",
    "\u{32}\u{20E3}", "\u{33}\u{20E3}", "\u{34}\u{20E3}", "\u{35}\u{20E3}", "\u{36}\u{20E3}", "\u{37}\u{20E3}", "\u{38}\u{20E3}", "\u{39}\u{20E3}",
    "\u{30}\u{20E3}", "\u{1F51F}", "\u{2757}", "\u{2753}", "\u{2665}", "\u{2666}", "\u{1F4AF}", "\u{1F517}",
    "\u{1F531}", "\u{1F534}", "\u{1F535}", "\u{1F536}", "\u{1F537}",
];

/// The four emoji for a call key (`g_a` is always the caller's share).
pub fn fingerprint(key: &[u8], g_a: &[u8]) -> [&'static str; 4] {
    let digest: [u8; 32] = Sha256::new().chain_update(key).chain_update(g_a).finalize().into();
    std::array::from_fn(|i| {
        let n = u64::from_be_bytes(digest[i * 8..i * 8 + 8].try_into().unwrap()) & 0x7FFF_FFFF_FFFF_FFFF;
        EMOJI[(n % EMOJI.len() as u64) as usize]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table_has_333_distinct_entries() {
        let set: std::collections::HashSet<_> = EMOJI.iter().collect();
        assert_eq!(set.len(), 333);
        assert_eq!(EMOJI[0], "\u{1F609}");
        assert_eq!(EMOJI[332], "\u{1F537}");
    }

    #[test]
    fn picks_emoji_from_the_digest() {
        // Indexes computed independently (Python hashlib) for this input.
        let key: Vec<u8> = (0..=255u8).collect();
        let got = fingerprint(&key, &[1u8; 256]);
        assert_eq!(got, [EMOJI[188], EMOJI[101], EMOJI[235], EMOJI[306]]);
    }

    #[test]
    fn different_keys_usually_differ() {
        assert_ne!(fingerprint(&[1; 256], &[2; 256]), fingerprint(&[1; 256], &[3; 256]));
    }
}
