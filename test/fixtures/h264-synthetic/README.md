# h264-synthetic — tiny synthetic H.264 MP4 fixtures (#472)

Why: CI's bundled LGPL ffmpeg has no H.264 encoder, so a test cannot make a picture the export can read frame by frame
(`ExportFrameSource`: MP4 + H.264). These three files stand in. All content is synthetic (a solid colour, or flat grey
with white frames; sine tones / beeps); no real footage, no names, no paths. Each file is under 100 KB. Made twice
from the commands below, the SHA-256 is identical (see `SHA256SUMS.txt`).

Made with ffmpeg 9.1 (gyan.dev essentials build, libx264, native aac), `-fflags +bitexact`, `threads=1`, no B-frames,
no metadata:

```
# tone-1ch.mp4 / tone-2ch.mp4: 2 s, 160x90 solid colour, 10 fps, 440 Hz tone (2ch: tone in the left channel only, right silent)
ffmpeg -v error -y -fflags +bitexact -f lavfi -i "color=c=0x3060c0:s=160x90:r=10:d=2" \
  -f lavfi -i "aevalsrc='<EXPR>':s=48000:d=2" -c:v libx264 -preset medium -crf 40 -g 20 -pix_fmt yuv420p \
  -x264-params threads=1:bframes=0 -c:a aac -b:a 16k -map_metadata -1 -movflags +faststart -shortest <OUT>
#   tone-1ch: EXPR=0.5*sin(2*PI*440*t)        tone-2ch: EXPR=0.5*sin(2*PI*440*t)|0

# obs-3600.mp4: 10 s, 320x180, 30 fps, grey with a white frame and a 20 ms 1 kHz beep at 1, 3.5, 6, 8.5 s,
# timestamps starting at 3600 s (the picture's start_time is 3600). Same filters as test/export-start-time.test.js's
# own makeSource (colour 0x646464 with white drawbox at the events, aevalsrc beeps), but MP4 instead of MKV, with
#   -c:v libx264 -preset medium -crf 45 -g 300 -pix_fmt yuv420p -x264-params threads=1:bframes=0
#   -c:a aac -b:a 12k -ac 1 -ar 48000 -output_ts_offset 3600 -movflags +faststart -map_metadata -1
# 10 s, not 2 s: the test's white frames and beeps sit at 1, 3.5, 6 and 8.5 s. Only ~20 KB: the picture is a flat colour,
# so most of the file is the sample tables.
```
