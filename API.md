# API local de FLACo! Desktop

Permite que otras apps de tu PC (polybar, Stream Deck, scripts, overlays de OBS, Home Assistant…) lean qué suena y lo controlen.

- Solo escucha en `127.0.0.1` / `::1` (puerto por defecto **7391**, cambiable en Ajustes → API local).
- **Todos** los pedidos necesitan el token: `Authorization: Bearer <token>`, `X-Flaco-Token: <token>` o `?token=<token>`.
- El token y el puerto están en `~/.config/flaco-desktop/api.json` (Linux; permisos 0600) y se ven/copian en Ajustes.
- Se rechazan pedidos con cabecera `Origin` (páginas web) salvo las que pongas en `apiOrigins` de `config.json`, y con `Host` que no sea local.
- Los parámetros pueden ir en el cuerpo JSON o en la query (`POST /v1/seek?delta=10`).
- Respuesta: `{"ok":true,...}` o `{"ok":false,"error":"..."}` (401 token, 409 el reproductor no puede hacerlo ahora, 503 la ventana no cargó).

## Leer
| Pedido | Qué da |
|---|---|
| `GET /v1/ping` | versión de la app |
| `GET /v1/status` | `ready, id, title, artist, album, album_id, dur, pos, playing, vol, shuffle, repeat (0/1/2), liked, idx, qlen, server ("main"/"ug"), online, offline, cover, at` |
| `GET /v1/queue` | `idx` y hasta 500 temas de la cola |
| `GET /v1/search?q=texto` | `artists, albums, tracks` |
| `GET /v1/events` | Server-Sent Events: `status` (cuando algo cambia) y `sync` (cada ~10 s). La posición se calcula con `pos` + `at` |

## Controlar (`POST`)
| Pedido | Parámetros |
|---|---|
| `/v1/play` `/v1/pause` `/v1/toggle` `/v1/next` `/v1/prev` | — |
| `/v1/seek` | `position` (s), `delta` (±s) o `percent` |
| `/v1/volume` | `volume` (0–1), `delta` o `mute` (true/false) |
| `/v1/shuffle` | `on` (omitido = alterna) |
| `/v1/repeat` | `mode`: `off`, `all`, `one` (omitido = cicla) |
| `/v1/like` | `on` (omitido = alterna) |
| `/v1/play-track` | `id` o `ids` (lista) y `start` |
| `/v1/play-album` | `id`, `shuffle` |
| `/v1/play-playlist` | `id`, `shuffle` |
| `/v1/queue-add` | `id` o `ids`, `next` (true = a continuación) |
| `/v1/window` | `action`: `show`, `hide`, `toggle` |
| `/v1/server` | `server`: `main` (FLACo!) o `ug` (_FLACo!) |

En la pantalla sin conexión solo andan play/pause/siguiente/anterior/seek/volumen/aleatorio.

## Ejemplos
```fish
set F ~/.config/flaco-desktop/api.json
set T (jq -r .token $F); set U (jq -r .url $F)
curl -H "Authorization: Bearer $T" $U/v1/status
curl -X POST -H "Authorization: Bearer $T" "$U/v1/seek?delta=10"
curl -X POST -H "Authorization: Bearer $T" -d '{"volume":0.4}' $U/v1/volume
```
Atajo incluido: `flaco-ctl now`, `flaco-ctl next`, `flaco-ctl volume +0.05`, `flaco-ctl search daft punk`, `flaco-ctl events`.

Polybar: `exec = flaco-ctl now` · Hyprland/KDE: atajo a `flaco-ctl toggle`.
