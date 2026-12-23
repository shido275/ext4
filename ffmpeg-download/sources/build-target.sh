#!/bin/bash
# Builds minimal zlib, mbedtls, lame and ffmpeg for one target with zig cc.
# usage: build-target.sh <tag> <zig-target> <ffarch> <ffos> <hosttriple> [extra-ldflags...]
set -e
ROOT=/c/Users/maoriboishido/AppData/Local/Temp/ffbuild
ROOTW=C:/Users/maoriboishido/AppData/Local/Temp/ffbuild
ZIG="$ROOTW/zig-windows-x86_64-0.13.0/zig.exe"
MAKE="$ROOTW/make/bin/make.exe"
TAG=$1; ZT=$2; ARCH=$3; OS=$4; HOST=$5; shift 5
EXTRA_LD="$*"
PREFIX="$ROOTW/out/$TAG"
SRC="$ROOT/src-$TAG"
export PATH="$ROOT/make/bin:$PATH"
OSLIBS=""
if [ "$OS" = "mingw32" ]; then OSLIBS="-lws2_32 -lbcrypt"; fi
mkdir -p "$ROOT/out/$TAG/lib" "$ROOT/out/$TAG/include" "$SRC"

echo "=== [$TAG] zlib"
mkdir -p "$SRC/zlib"
cd "$ROOT/zlib-1.3.1"
OBJ="$ROOT/tmp-$TAG-zlib"
mkdir -p "$OBJ"
for f in adler32 compress crc32 deflate infback inffast inflate inftrees trees uncompr zutil; do
  "$ZIG" cc -target "$ZT" -O2 -c "$ROOT/zlib-1.3.1/$f.c" -o "$OBJ/$f.o"
done
rm -f "$ROOT/out/$TAG/lib/libz.a"
"$ZIG" ar rcs "$ROOT/out/$TAG/lib/libz.a" "$OBJ"/*.o
cp "$ROOT/zlib-1.3.1/zlib.h" "$ROOT/zlib-1.3.1/zconf.h" "$ROOT/out/$TAG/include/"

echo "=== [$TAG] mbedtls"
if [ ! -d "$SRC/mbedtls" ]; then cp -r "$ROOT/mbedtls-3.6.4" "$SRC/mbedtls"; fi
cd "$SRC/mbedtls"
# Keep the generated files shipped in the release tarball: no python packages are needed for them.
touch library/error.c library/version_features.c library/ssl_debug_helpers_generated.c library/psa_crypto_driver_wrappers.h library/psa_crypto_driver_wrappers_no_static.c
"$MAKE" -C library -j8 CC="$ZIG cc -target $ZT" AR="$ZIG ar" RANLIB="$ZIG ranlib" CFLAGS="-O2 -DNDEBUG" static
cp "$SRC/mbedtls/library/libmbedtls.a" "$SRC/mbedtls/library/libmbedx509.a" "$SRC/mbedtls/library/libmbedcrypto.a" "$ROOT/out/$TAG/lib/"
cp -r "$SRC/mbedtls/include/mbedtls" "$SRC/mbedtls/include/psa" "$ROOT/out/$TAG/include/" 2>/dev/null || true

echo "=== [$TAG] lame"
if [ ! -d "$SRC/lame" ]; then cp -r "$ROOT/lame-3.100" "$SRC/lame"; fi
cd "$SRC/lame"
if [ ! -f config.status ]; then
  CC="$ZIG cc -target $ZT" CXX="$ZIG c++ -target $ZT" AR="$ZIG ar" RANLIB="$ZIG ranlib" LD="$ZIG cc -target $ZT" \
  ./configure --host="$HOST" --prefix="$PREFIX" --disable-shared --enable-static --disable-frontend --disable-gtktest --disable-mp3x --disable-nasm CFLAGS="-O2" > "$ROOT/lame-conf-$TAG.log" 2>&1 || { tail -30 "$ROOT/lame-conf-$TAG.log"; exit 1; }
fi
# LAME's old libtool takes a wrapper CC (zig cc) for MSVC. Use $AR and .a archives instead.
python - <<'PY'
import pathlib
p = pathlib.Path("libtool")
s = p.read_text(encoding="utf-8", errors="surrogateescape")
a = r'old_archive_cmds="lib -OUT:\$oldlib\$oldobjs\$old_deplibs"'
s = s.replace(a, "old_archive_cmds='$AR $AR_FLAGS $oldlib$oldobjs'").replace('\nlibext=lib\n', '\nlibext=a\n')
p.write_text(s, encoding="utf-8", errors="surrogateescape")
PY
"$MAKE" -j8 > "$ROOT/lame-make-$TAG.log" 2>&1 || { tail -30 "$ROOT/lame-make-$TAG.log"; exit 1; }
"$MAKE" install >> "$ROOT/lame-make-$TAG.log" 2>&1 || { tail -30 "$ROOT/lame-make-$TAG.log"; exit 1; }
ls "$ROOT/out/$TAG/lib/libmp3lame.a"

echo "=== [$TAG] ffmpeg"
mkdir -p "$ROOT/ff-$TAG"
cd "$ROOTW/ff-$TAG"
LDOPT=""
ASMOPT=""
CCARG="$ZIG cc -target $ZT"
if [ "$OS" = "darwin" ]; then
  ASMOPT="--disable-asm"
  # zig 0.13 on Windows fails on: cc -E -o out in for macOS targets (error: AccessDenied).
  cat > "$ROOT/maccc-$TAG.sh" <<EOF
#!/bin/bash
for a in "\$@"; do
  if [ "\$a" = "-E" ]; then
    out=""; args=(); prev=""
    for b in "\$@"; do
      if [ "\$prev" = "-o" ]; then out="\$b"; prev=""; continue; fi
      if [ "\$b" = "-o" ]; then prev="-o"; continue; fi
      args+=("\$b")
    done
    if [ -n "\$out" ]; then exec "$ZIG" cc -target $ZT "\${args[@]}" > "\$out"; fi
    exec "$ZIG" cc -target $ZT "\${args[@]}"
  fi
done
exec "$ZIG" cc -target $ZT "\$@"
EOF
  chmod +x "$ROOT/maccc-$TAG.sh"
  CCARG="$ROOTW/maccc-$TAG.sh"
  # FFmpeg adds -Wl,-dynamic,-search_paths_first on darwin; zig's linker rejects -dynamic.
  cat > "$ROOT/macld-$TAG.sh" <<EOF
#!/bin/bash
args=()
for a in "\$@"; do
  case "\$a" in
    -Wl,-dynamic,-search_paths_first) args+=("-Wl,-search_paths_first");;
    -Wl,-dynamic,*) args+=("-Wl,\${a#-Wl,-dynamic,}");;
    *) args+=("\$a");;
  esac
done
exec "$ZIG" cc -target $ZT "\${args[@]}"
EOF
  chmod +x "$ROOT/macld-$TAG.sh"
  LDOPT="--ld=$ROOTW/macld-$TAG.sh"
fi
if [ ! -f config.h ]; then
  "$ROOTW/ffmpeg-8.1.4/configure" \
    --prefix="$PREFIX" \
    --enable-cross-compile --arch="$ARCH" --target-os="$OS" \
    --cc="$CCARG" --cxx="$ZIG c++ -target $ZT" --host-cc="$ZIG cc" $LDOPT $ASMOPT \
    --ar="$ZIG ar" --ranlib="$ZIG ranlib" --strip="$ZIG strip" \
    --disable-everything \
    --enable-ffmpeg --disable-ffprobe --disable-ffplay \
    --disable-doc --enable-debug=0 --disable-autodetect --enable-small \
    --enable-version3 --disable-stripping \
    --disable-x86asm --disable-iconv --disable-swscale --disable-avdevice \
    --enable-network \
    --enable-libmp3lame --enable-zlib --enable-mbedtls \
    --enable-protocol=file,pipe,http,https,tcp,tls,udp \
    --enable-demuxer=hls,mpegts,mov,matroska,mp3,flac,aac,image2,jpeg_pipe,png_pipe \
    --enable-decoder=aac,mp3,flac,opus,vorbis,mjpeg,png \
    --enable-encoder=libmp3lame,flac,aac \
    --enable-muxer=mp3,flac,ipod \
    --enable-filter=abuffer,abuffersink,buffer,buffersink,anull,aresample,aformat,format,null \
    --extra-cflags="-I$PREFIX/include" \
    --extra-ldflags="-L$PREFIX/lib $EXTRA_LD" \
    --extra-libs="-lmbedtls -lmbedx509 -lmbedcrypto -lz $OSLIBS" \
    > "$ROOT/ff-conf-$TAG.log" 2>&1 || { tail -40 "$ROOT/ff-conf-$TAG.log"; exit 1; }
fi
# configure records the source path with MSYS /c/... paths; native make needs C:/...
python - <<'PY'
import pathlib
a = "/c/Users/maoriboishido/AppData/Local/Temp/ffbuild/ffmpeg-8.1.4"
b = "C:/Users/maoriboishido/AppData/Local/Temp/ffbuild/ffmpeg-8.1.4"
for f in ["Makefile", "ffbuild/config.mak"]:
    p = pathlib.Path(f)
    if p.exists():
        s = p.read_text(encoding="utf-8", errors="surrogateescape")
        p.write_text(s.replace(a, b), encoding="utf-8", errors="surrogateescape")
PY
"$MAKE" -j8 > "$ROOT/ff-make-$TAG.log" 2>&1 || { tail -40 "$ROOT/ff-make-$TAG.log"; exit 1; }
for exe in ffmpeg ffmpeg.exe; do
  if [ -f "ffmpeg" ] || [ -f "ffmpeg.exe" ]; then break; fi
done
ls -la ffmpeg* 2>/dev/null | head -3
echo "=== [$TAG] done"
