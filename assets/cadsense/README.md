# cadsense logo

`logo-source.png` is the original blueprint artwork from
https://github.com/AadiJo/cadsense/blob/main/assets/cadsense/logo-source.png.

`logo-1024.png`, `logo-180.png`, `favicon.ico`, and `windows.ico` show the CS letters
as white ceramic over that blueprint. The letters were traced from `logo-source.png`
and rendered in 3D with Vitrum (https://usevitrum.com) using its Ceramic finish, face
on. They were then composited over `logo-source.png` with the grid faded to 45%. The
dimension lines, rim, and paper texture are unchanged. The ICO files hold PNG-encoded
entries: 16, 32, and 48 px for the favicon, plus 24, 64, 128, and 256 px for Windows.
The marketing site's icons in `apps/marketing/public` are exported from the same render.

`logo-mac-1024.png` is the macOS dock and app icon. The dock expects the tile inset on
Apple's icon grid (an 824 px tile centered on the 1024 px canvas), so a full-bleed tile
looks about 24% larger than its neighbors. It is `logo-1024.png` scaled to 824 px with a
soft shadow. Rebuild it whenever `logo-1024.png` changes:

```sh
ffmpeg -y -i assets/cadsense/logo-1024.png -filter_complex "\
[0:v]format=rgba,scale=824:824:flags=lanczos,split[tile][sh];\
[sh]colorchannelmixer=rr=0:gg=0:bb=0:aa=0.3,pad=1024:1024:100:112:color=black@0,gblur=sigma=12:planes=15[shadow];\
[shadow][tile]overlay=100:100:format=auto,format=rgba" -frames:v 1 assets/cadsense/logo-mac-1024.png
```

Development, nightly, and production share this CS artwork and use these files
directly. Run `vp run icons:export` to refresh the web app's copies in
`apps/web/public`, or `vp run icons:check` to verify they match byte for byte.
