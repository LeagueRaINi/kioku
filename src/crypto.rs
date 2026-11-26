use std::fs::OpenOptions;
use std::io::Write;
use std::path::Path;

use anyhow::{Context, bail};
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{Key, XChaCha20Poly1305, XNonce};
use rand::TryRng;

use crate::config::Config;

const SEAL_PREFIX: &str = "enc:v1:";
const SEAL_CONTEXT: &str = "kioku secrets v1";
const NONCE_LEN: usize = 24;
const TAG_LEN: usize = 16;

/// Master key protecting secrets at rest. Never stored in the database.
#[derive(Clone)]
pub struct MasterKey([u8; 32]);

impl std::fmt::Debug for MasterKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("MasterKey(<redacted>)")
    }
}

fn os_random(buf: &mut [u8]) {
    if let Err(e) = rand::rngs::SysRng.try_fill_bytes(buf) {
        tracing::warn!("OS random source failed ({e}); using the thread CSPRNG");
        rand::fill(buf);
    }
}

fn parse_hex_key(value: &str) -> Option<[u8; 32]> {
    let mut key = [0u8; 32];
    let value = value.trim();
    (value.len() == 64 && hex::decode_to_slice(value, &mut key).is_ok()).then_some(key)
}

/// Creates `path` with a fresh random key (hex + newline), mode 0600 on unix from the start.
/// Returns `Ok(false)` when the file already exists.
fn create_key_file(path: &Path) -> anyhow::Result<bool> {
    if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).with_context(|| format!("creating directory {}", parent.display()))?;
    }
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = match options.open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
        Err(e) => return Err(e).with_context(|| format!("creating master key file {}", path.display())),
    };
    let mut key = [0u8; 32];
    os_random(&mut key);
    let contents = format!("{}\n", hex::encode(key));
    file.write_all(contents.as_bytes())
        .and_then(|()| file.sync_all())
        .with_context(|| format!("writing master key file {}", path.display()))?;
    Ok(true)
}

impl MasterKey {
    /// `KIOKU_MASTER_KEY` (64 hex) if set, else the key file (created with a random key when
    /// missing). Blocking file I/O: call at startup or on a blocking thread.
    pub fn load(config: &Config) -> anyhow::Result<Self> {
        if let Some(value) = &config.master_key {
            return parse_hex_key(value)
                .map(Self)
                .context("KIOKU_MASTER_KEY must be exactly 64 hex characters (32 bytes)");
        }

        let path = &config.master_key_file;
        if create_key_file(path)? {
            tracing::info!(
                "generated a new master key at {}; keep this file outside the data directory \
                 (or pass KIOKU_MASTER_KEY) so database backups do not contain it",
                path.display()
            );
        }
        let contents = std::fs::read_to_string(path)
            .with_context(|| format!("reading master key file {}", path.display()))?;
        match parse_hex_key(&contents) {
            Some(key) => Ok(Self(key)),
            None => bail!("master key file {} must contain exactly 64 hex characters", path.display()),
        }
    }

    /// Independent 32-byte subkey: `blake3::derive_key(context, master)`.
    pub fn derive(&self, context: &str) -> [u8; 32] {
        blake3::derive_key(context, &self.0)
    }

    fn cipher(&self) -> XChaCha20Poly1305 {
        XChaCha20Poly1305::new(&Key::from(self.derive(SEAL_CONTEXT)))
    }

    /// XChaCha20-Poly1305 with a random 24-byte nonce under `derive("kioku secrets v1")`,
    /// `aad` bound as associated data. Output: `"enc:v1:" + hex(nonce || ciphertext)`.
    pub fn seal(&self, aad: &str, plaintext: &str) -> String {
        let mut nonce = [0u8; NONCE_LEN];
        os_random(&mut nonce);
        let payload = Payload { msg: plaintext.as_bytes(), aad: aad.as_bytes() };
        let mut sealed = nonce.to_vec();
        match self.cipher().encrypt(&XNonce::from(nonce), payload) {
            Ok(ciphertext) => sealed.extend_from_slice(&ciphertext),
            // Only reachable for inputs beyond the AEAD length limit; the truncated value
            // below never opens, so nothing readable is stored.
            Err(e) => tracing::error!("sealing a secret failed: {e}"),
        }
        format!("{SEAL_PREFIX}{}", hex::encode(sealed))
    }

    /// Err when the value is not `enc:v1:…`, the key is wrong, the aad differs or the data was altered.
    pub fn open(&self, aad: &str, sealed: &str) -> anyhow::Result<String> {
        let Some(encoded) = sealed.strip_prefix(SEAL_PREFIX) else {
            bail!("value is not an encrypted secret");
        };
        let raw = hex::decode(encoded).context("encrypted secret is not valid hex")?;
        if raw.len() < NONCE_LEN + TAG_LEN {
            bail!("encrypted secret is truncated");
        }
        let (nonce, ciphertext) = raw.split_at(NONCE_LEN);
        let nonce: [u8; NONCE_LEN] = nonce.try_into().context("encrypted secret has a malformed nonce")?;
        let nonce = XNonce::from(nonce);
        let plaintext = self
            .cipher()
            .decrypt(&nonce, Payload { msg: ciphertext, aad: aad.as_bytes() })
            .map_err(|_| anyhow::anyhow!("secret cannot be decrypted (wrong master key, other field, or altered data)"))?;
        String::from_utf8(plaintext).context("decrypted secret is not UTF-8")
    }
}
