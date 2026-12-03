/* Single-threaded pthread stand-in for the WASI build of libde265.
 * The decoder is only ever driven from one thread (worker threads are never
 * started), so locks are no-ops and thread creation fails cleanly.
 * SPDX-License-Identifier: GPL-3.0-or-later */
#ifndef UB_PTHREAD_STUB_H
#define UB_PTHREAD_STUB_H
#include <errno.h>
#include <sys/types.h> /* WASI libc defines the pthread_* types */
static inline int pthread_create(pthread_t* t, const pthread_attr_t* a, void* (*fn)(void*), void* arg) {
  (void)t; (void)a; (void)fn; (void)arg; return EAGAIN;
}
static inline int pthread_join(pthread_t t, void** r) { (void)t; (void)r; return 0; }
static inline int pthread_mutex_init(pthread_mutex_t* m, const pthread_mutexattr_t* a) { (void)m; (void)a; return 0; }
static inline int pthread_mutex_destroy(pthread_mutex_t* m) { (void)m; return 0; }
static inline int pthread_mutex_lock(pthread_mutex_t* m) { (void)m; return 0; }
static inline int pthread_mutex_unlock(pthread_mutex_t* m) { (void)m; return 0; }
static inline int pthread_cond_init(pthread_cond_t* c, const pthread_condattr_t* a) { (void)c; (void)a; return 0; }
static inline int pthread_cond_destroy(pthread_cond_t* c) { (void)c; return 0; }
static inline int pthread_cond_signal(pthread_cond_t* c) { (void)c; return 0; }
static inline int pthread_cond_broadcast(pthread_cond_t* c) { (void)c; return 0; }
static inline int pthread_cond_wait(pthread_cond_t* c, pthread_mutex_t* m) { (void)c; (void)m; return 0; }
#endif
