#include <stddef.h>
#include <stdint.h>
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

static secp256k1_context* ctx(void) {
    static secp256k1_context* c = NULL;
    if (!c) c = secp256k1_context_create(SECP256K1_CONTEXT_SIGN | SECP256K1_CONTEXT_VERIFY);
    return c;
}

/* 1 iff pk32 is a valid x-only pubkey: x < p and x^3+7 has a square root. */
int shim_pubkey_parse(const unsigned char* pk32, size_t pk_len) {
    secp256k1_xonly_pubkey xpk;
    if (pk_len != 32) return 0;
    return secp256k1_xonly_pubkey_parse(ctx(), &xpk, pk32) ? 1 : 0;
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

