/* Force-included into every libde265 translation unit for the WASI build.
 * The WASI libc++ is built without thread support, so std::mutex and
 * std::lock_guard are absent; libde265 only uses them to guard one-time
 * global initialisation, which is safe as a no-op in a single-threaded
 * instance. SPDX-License-Identifier: GPL-3.0-or-later */
#ifdef __cplusplus
#include <mutex>
#if defined(_LIBCPP_HAS_NO_THREADS) || !defined(_LIBCPP_HAS_THREADS) || (defined(_LIBCPP_HAS_THREADS) && !_LIBCPP_HAS_THREADS)
namespace std {
struct mutex { void lock() {} void unlock() {} bool try_lock() { return true; } };
template <class M> struct lock_guard {
  explicit lock_guard(M& m) : m_(m) { m_.lock(); }
  ~lock_guard() { m_.unlock(); }
  lock_guard(const lock_guard&) = delete;
  lock_guard& operator=(const lock_guard&) = delete;
  M& m_;
};
}
#endif
#endif
