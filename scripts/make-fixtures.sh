#!/usr/bin/env bash
# Generate synthetic HEVC test footage (ffmpeg test patterns; no third-party
# content, dedicated to the public domain under CC0-1.0) plus reference
# per-frame MD5s from ffmpeg's own HEVC decoder.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
FX="$ROOT/fixtures"
PUB="$ROOT/src/public/samples"
mkdir -p "$FX" "$PUB"
FF="ffmpeg -hide_banner -loglevel error -y"
X265_IP="keyint=30:min-keyint=30:bframes=0:scenecut=0:log-level=error"
X265_B="keyint=30:min-keyint=30:bframes=3:scenecut=0:log-level=error"

# 1. Annex-B elementary streams with reference MD5s (decoder conformance).
$FF -f lavfi -i testsrc2=size=640x360:rate=30 -frames:v 60 -pix_fmt yuv420p \
  -c:v libx265 -x265-params "$X265_IP" "$FX/main-ip-640x360.hevc"
$FF -f lavfi -i testsrc2=size=640x360:rate=30 -frames:v 60 -pix_fmt yuv420p \
  -c:v libx265 -x265-params "$X265_B" "$FX/main-bframes-640x360.hevc"
$FF -f lavfi -i testsrc2=size=640x360:rate=30 -frames:v 30 -pix_fmt yuv420p10le \
  -c:v libx265 -x265-params "$X265_IP" "$FX/main10-ip-640x360.hevc"
for f in main-ip-640x360 main-bframes-640x360 main10-ip-640x360; do
  $FF -i "$FX/$f.hevc" -f framemd5 -c:v rawvideo "$FX/$f.framemd5"
done

# 2. Fragmented MP4 (what an MSE-based player is fed), video + AAC audio.
#    hvc1: parameter sets only in hvcC; hev1: parameter sets also in-band.
for tag in hvc1 hev1; do
  $FF -f lavfi -i testsrc2=size=640x360:rate=30 -f lavfi -i sine=frequency=440:sample_rate=48000 \
    -t 4 -pix_fmt yuv420p -c:v libx265 -x265-params "$X265_IP" -tag:v $tag \
    -c:a aac -b:a 64k -movflags +frag_keyframe+empty_moov+default_base_moof \
    -frag_duration 500000 "$FX/av-$tag-640x360.mp4"
done
# Video-only fragmented stream with small (~100 ms) fragments, like a live feed.
$FF -f lavfi -i testsrc2=size=640x360:rate=30 -t 4 -pix_fmt yuv420p -c:v libx265 \
  -x265-params "$X265_IP" -tag:v hvc1 \
  -movflags +frag_every_frame+empty_moov+default_base_moof "$FX/live-hvc1-640x360.mp4"
# Progressive (non-fragmented) MP4 like a Protect export.
$FF -f lavfi -i testsrc2=size=640x360:rate=30 -t 2 -pix_fmt yuv420p -c:v libx265 \
  -x265-params "$X265_IP" -tag:v hvc1 -movflags +faststart "$FX/export-hvc1-640x360.mp4"

# B-frames in fMP4 (composition offsets): checks pts mapping of reordered output.
$FF -f lavfi -i testsrc2=size=320x180:rate=30 -frames:v 45 -pix_fmt yuv420p -c:v libx265 \
  -x265-params "$X265_B" -tag:v hvc1 \
  -movflags +frag_keyframe+empty_moov+default_base_moof "$FX/bframes-hvc1-320x180.mp4"
$FF -i "$FX/bframes-hvc1-320x180.mp4" -f framemd5 -c:v rawvideo "$FX/bframes-hvc1-320x180.framemd5"

# 3. Tiny bundled sample for the in-extension compatibility test.
$FF -f lavfi -i testsrc2=size=320x180:rate=30 -t 1 -pix_fmt yuv420p -c:v libx265 \
  -x265-params "$X265_IP" -tag:v hvc1 \
  -movflags +frag_keyframe+empty_moov+default_base_moof "$PUB/compat-hevc-320x180.mp4"
$FF -i "$PUB/compat-hevc-320x180.mp4" -f framemd5 -c:v rawvideo "$FX/compat-hevc-320x180.framemd5"
ls -la "$FX" "$PUB"
