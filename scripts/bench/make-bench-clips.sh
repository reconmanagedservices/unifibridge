#!/usr/bin/env bash
# Camera-like HEVC clips for decoder benchmarks (not committed; ~10 MB).
# Moving pattern + sensor-style noise, 1 s GOP, CBR-ish bitrates typical of
# UniFi Protect high-quality streams.
set -euo pipefail
OUT="${1:-.cache/bench}"
mkdir -p "$OUT"
gen() { # name size fps bitrate seconds
  [ -f "$OUT/$1.hevc" ] && return
  ffmpeg -loglevel error -y -f lavfi -i "testsrc2=size=$2:rate=$3,noise=alls=12:allf=t" -t "$5" \
    -c:v libx265 -preset fast -x265-params "keyint=$3:min-keyint=$3:bframes=0:log-level=error" \
    -b:v "$4" -pix_fmt yuv420p -f hevc "$OUT/$1.hevc"
}
gen 1080p30 1920x1080 30 4M 6
gen 4k15 3840x2160 15 8M 4
