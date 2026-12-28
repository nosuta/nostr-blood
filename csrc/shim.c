#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <string.h>
#include "secp256k1.h"
#include "secp256k1_extrakeys.h"
#include "secp256k1_schnorrsig.h"

/* Freestanding/wasi: replace libsecp256k1's stdio-based default callbacks. */
void secp256k1_default_illegal_callback_fn(const char* str, void* data) {
    (void)str; (void)data;
    __builtin_trap();
}
void secp256k1_default_error_callback_fn(const char* str, void* data) {
    (void)str; (void)data;
    __builtin_trap();
}

#ifdef __wasm32__
/* VERIFY_CHECK failure path in secp256k1.c references stdio symbols. */
void* stderr;
int fprintf(void* stream, const char* format, ...) {
    (void)stream; (void)format;
    return 0;
}
void abort(void) { __builtin_trap(); }
#endif

#if defined(__wasm32__)
/* Wasm tasks run cooperatively on one thread: plain lazy init. */
static secp256k1_context* ctx(void) {
    static secp256k1_context* c = NULL;
    if (!c) c = secp256k1_context_create(SECP256K1_CONTEXT_SIGN | SECP256K1_CONTEXT_VERIFY);
    return c;
}
#else
#include <pthread.h>
/* The context is read-only after creation and every shim entry
   point keeps its working state on the caller's stack, so the
   exported operations are safe to call concurrently once the
   context exists. pthread_once makes the lazy creation itself
   race-free; without it two threads could create (and leak) two
   contexts and race the pointer store. */
static secp256k1_context* g_ctx = NULL;
static void init_ctx(void) {
    g_ctx = secp256k1_context_create(SECP256K1_CONTEXT_SIGN | SECP256K1_CONTEXT_VERIFY);
}
static secp256k1_context* ctx(void) {
    static pthread_once_t once = PTHREAD_ONCE_INIT;
    (void)pthread_once(&once, init_ctx);
    return g_ctx;
}
#endif

/* 1 iff pk32 is a valid x-only pubkey: x < p and x^3+7 has a square root. */
int shim_pubkey_parse(const unsigned char* pk32, size_t pk_len) {
    secp256k1_xonly_pubkey xpk;
    if (pk_len != 32) return 0;
    return secp256k1_xonly_pubkey_parse(ctx(), &xpk, pk32) ? 1 : 0;
}

/* ECDH: out32 = affine X coordinate (32B BE) of sk * pubpoint, where the
 * x-only pubkey is decompressed with even Y (0x02 prefix). This matches Go
 * nip44.computeSharedSecret / nip04.ComputeSharedSecret exactly, via the
 * public tweak API only: FFI users must not swap in libsecp256k1's default
 * ECDH hash, which is not the raw X coordinate. */
int shim_ecdh(const unsigned char* pub32, size_t pub_len,
              const unsigned char* sk, size_t sk_len, unsigned char* out32) {
    secp256k1_pubkey pk;
    secp256k1_xonly_pubkey xpk;
    unsigned char full[33];
    if (pub_len != 32 || sk_len != 32) return 0;
    full[0] = 0x02;
    memcpy(full + 1, pub32, 32);
    if (!secp256k1_ec_pubkey_parse(ctx(), &pk, full, 33)) return 0;
    if (!secp256k1_ec_pubkey_tweak_mul(ctx(), &pk, sk)) return 0;
    if (!secp256k1_xonly_pubkey_from_pubkey(ctx(), &xpk, NULL, &pk)) return 0;
    return secp256k1_xonly_pubkey_serialize(ctx(), out32, &xpk) ? 1 : 0;
}

/* Compressed pubkey (33 bytes, 0x02/0x03 prefix by Y parity) for a secret
 * key — needed for BIP32 public child derivation data. */
int shim_pubkey_compressed(const unsigned char* sk, size_t sk_len, unsigned char* out33) {
    secp256k1_pubkey pk;
    size_t outlen = 33;
    if (sk_len != 32) return 0;
    if (!secp256k1_ec_pubkey_create(ctx(), &pk, sk)) return 0;
    return secp256k1_ec_pubkey_serialize(ctx(), out33, &outlen, &pk, SECP256K1_EC_COMPRESSED) ? 1 : 0;
}

/* BIP32 private child derivation step: seckey += tweak (mod n), in place.
 * Fails (returns 0, seckey untouched semantics per libsecp256k1) when the
 * tweak is >= n or the result is 0/invalid. */
int shim_privkey_tweak_add(unsigned char* sk32, size_t sk_len,
                           const unsigned char* tweak32, size_t tweak_len) {
    if (sk_len != 32 || tweak_len != 32) return 0;
    return secp256k1_ec_seckey_tweak_add(ctx(), sk32, tweak32) ? 1 : 0;
}

/* Blood ABI: [u8] slice = (ptr, len); @ptr = flat ptr. Signatures match spike_check.blood. */
int shim_pubkey(const unsigned char* sk, size_t sk_len, unsigned char* out32) {
    if (sk_len != 32) return 0;
    secp256k1_pubkey pk;
    secp256k1_xonly_pubkey xpk;
    int parity = 0;
    if (!secp256k1_ec_pubkey_create(ctx(), &pk, sk)) return 0;
    if (!secp256k1_xonly_pubkey_from_pubkey(ctx(), &xpk, &parity, &pk)) return 0;
    return secp256k1_xonly_pubkey_serialize(ctx(), out32, &xpk) ? 1 : 0;
}

int shim_schnorr_sign(const unsigned char* msg32, size_t msg_len,
                      const unsigned char* sk, size_t sk_len,
                      const unsigned char* aux32, unsigned char* sig64) {
    secp256k1_keypair kp;
    if (msg_len != 32 || sk_len != 32) return 0;
    if (!secp256k1_keypair_create(ctx(), &kp, sk)) return 0;
    return secp256k1_schnorrsig_sign32(ctx(), sig64, msg32, &kp, aux32) ? 1 : 0;
}

int shim_schnorr_verify(const unsigned char* sig64,
                        const unsigned char* msg32, size_t msg_len,
                        const unsigned char* pub32, size_t pub_len) {
    secp256k1_xonly_pubkey xpk;
    if (msg_len != 32 || pub_len != 32) return 0;
    if (!secp256k1_xonly_pubkey_parse(ctx(), &xpk, pub32)) return 0;
    return secp256k1_schnorrsig_verify(ctx(), sig64, msg32, msg_len, &xpk) ? 1 : 0;
}

