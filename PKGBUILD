# Maintainer: 8noro <tu@mail>
pkgname=flaco-desktop
pkgver=1.3.0
pkgrel=2
_commit=7e12885e8292bba9f0c474d1f0b819108e062bf9
pkgdesc="Cliente de escritorio de FLACo! (Electron) con descargas offline y Discord Rich Presence"
arch=('any')
url="https://github.com/8noro/flaco-desktop"
license=('LicenseRef-OCL-1.1')
depends=('electron')
source=("$pkgname-$pkgver-$pkgrel.tar.gz::$url/archive/$_commit.tar.gz")
sha256sums=('e6aa2afcaed11e1bbd911fb42098771b9f071c178868df89e165395a77c81df7')

package() {
  cd "$srcdir/flaco-desktop-$_commit"
  install -d "$pkgdir/usr/lib/$pkgname" "$pkgdir/usr/bin"
  cp -r main.js config.js dl-crypto.js downloads.js offline-protocol.js \
        bridge.js sync.js presence.js discord-rpc.js page-state.js page-control.js localapi.js \
        package.json icon.png ui "$pkgdir/usr/lib/$pkgname/"

  printf '#!/bin/sh\nexec electron --ozone-platform-hint=auto /usr/lib/flaco-desktop "$@"\n' \
    > "$pkgdir/usr/bin/flaco-desktop"
  chmod 755 "$pkgdir/usr/bin/flaco-desktop"

  install -Dm755 packaging/flaco-ctl "$pkgdir/usr/bin/flaco-ctl"
  install -Dm644 API.md "$pkgdir/usr/share/doc/$pkgname/API.md"
  install -Dm644 packaging/flaco-desktop.desktop \
    "$pkgdir/usr/share/applications/flaco-desktop.desktop"
  install -Dm644 icon.png \
    "$pkgdir/usr/share/icons/hicolor/256x256/apps/flaco-desktop.png"
  install -Dm644 LICENSE "$pkgdir/usr/share/licenses/$pkgname/LICENSE"
}
