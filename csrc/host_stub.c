// Native stubs for the web host imports declared by the JsHost extern
// service in transport/web_shell.blood (see docs/WEB_HOST_CONTRACT.md).
//
// On wasm32 this file is empty: the host_* symbols stay undefined at link
// time (--allow-undefined) and are satisfied by the JS host's import
// object. Natively the stubs record every call into a log buffer so the
// web shell tests can assert exactly what the shell asked the host to do
// (host_stub_reset / host_stub_log / host_stub_set_now are test hooks,
// declared by an extern service in transport/web_shell_tests.blood).
#ifndef __wasm32__

#include <stdarg.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static char log_buf[262144];
static size_t log_len = 0;
static int64_t stub_now_ms = 0;

static void logf(const char *fmt, ...) {
    if (log_len >= sizeof(log_buf) - 64) {
        return;
    }
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(log_buf + log_len, sizeof(log_buf) - log_len, fmt, ap);
    va_end(ap);
    if (n > 0) {
        log_len += (size_t)n;
    }
}

int32_t host_stub_reset(void) {
    log_len = 0;
    log_buf[0] = '\0';
    return 0;
}

int64_t host_stub_log(char *out, size_t cap) {
    size_t n = log_len < cap ? log_len : cap;
    memcpy(out, log_buf, n);
    return (int64_t)n;
}

void host_stub_set_now(int64_t ms) {
    stub_now_ms = ms;
}

int32_t host_open(int64_t conn_id, const char *url, size_t url_len) {
    logf("open %lld %.*s\n", (long long)conn_id, (int)url_len, url);
    return 0;
}

int32_t host_send_text(int64_t conn_id, const char *text, size_t text_len) {
    logf("send %lld %.*s\n", (long long)conn_id, (int)text_len, text);
    return 0;
}

int32_t host_ping(int64_t conn_id) {
    logf("ping %lld\n", (long long)conn_id);
    return 0;
}

int32_t host_close(int64_t conn_id, uint32_t code, const char *reason, size_t reason_len) {
    logf("close %lld %u %.*s\n", (long long)conn_id, code, (int)reason_len, reason);
    return 0;
}

int32_t host_fetch(int64_t fetch_id, const char *url, size_t url_len, const char *headers,
                   size_t headers_len, const char *body, size_t body_len) {
    logf("fetch %lld %.*s | %.*s | %.*s\n", (long long)fetch_id, (int)url_len, url,
         (int)headers_len, headers, (int)body_len, body);
    return 0;
}

int64_t host_random(uint64_t n, uint8_t *out) {
    for (uint64_t i = 0; i < n; i++) {
        out[i] = (uint8_t)(i * 167ULL + 13ULL);
    }
    return (int64_t)n;
}

uint64_t host_now_ms(void) {
    return (uint64_t)stub_now_ms;
}


// JsWs (transport/js_ws.blood) native stubs: Pool probes
// std.sys.Net first and never calls these natively; they fail
// closed so a stray web-path call cannot hang.
int64_t host_ws_connect(const char *url, size_t url_len, int64_t timeout_ms) {
    (void)url;
    (void)url_len;
    (void)timeout_ms;
    return -1;
}

int32_t host_ws_send(int64_t conn_id, const char *data, size_t len, int64_t timeout_ms) {
    (void)conn_id;
    (void)data;
    (void)len;
    (void)timeout_ms;
    return -1;
}

int64_t host_ws_recv(int64_t conn_id, uint8_t *out, size_t out_cap, int64_t timeout_ms) {
    (void)conn_id;
    (void)out;
    (void)out_cap;
    (void)timeout_ms;
    return -1;
}

int32_t host_ws_ping(int64_t conn_id) {
    (void)conn_id;
    return -1;
}

int32_t host_ws_close(int64_t conn_id, int64_t code, const char *reason, size_t reason_len) {
    (void)conn_id;
    (void)code;
    (void)reason;
    (void)reason_len;
    return 0;
}

#endif /* __wasm32__ */
