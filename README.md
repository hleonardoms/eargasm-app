# Eargasm

Ecualizador paramétrico de sistema para macOS, escrito en Rust (Tauri + motor de audio nativo).

Captura **todo el audio del sistema**, lo silencia en origen, le aplica el EQ y lo envía a la salida que elijas (altavoces, AirPods, interfaz USB…). No necesita drivers virtuales: usa los *Core Audio Process Taps* de macOS 14.2+.

## Uso

Requisitos: Rust (`rustup`), la CLI de Tauri y Xcode Command Line Tools.

```bash
cargo install tauri-cli --version "^2"   # una sola vez: instala `cargo tauri`

./scripts/install-app.sh                 # compila la versión release y la instala en /Applications

cd src-tauri
cargo tauri build --debug --bundles app  # compila Eargasm.app (debug)…
open target/debug/bundle/macos/Eargasm.app  # …y la abre
cargo tauri dev                          # binario sin empaquetar, útil para la interfaz (ver nota)
cargo test                               # pruebas del DSP
```

> En `cargo tauri dev` el binario no va dentro de un `.app`, así que macOS atribuye la captura de audio a la terminal; para probar el audio usa el bundle.
>
> Diagnóstico: `open -n --env EARGASM_DEBUG=1 --stderr /tmp/eargasm.log src-tauri/target/debug/bundle/macos/Eargasm.app` registra los eventos del motor (`EARGASM_DEBUG=all` incluye los medidores).

La primera vez macOS pedirá permiso de **Grabación de audio del sistema**. Si lo deniegas, el EQ no recibe audio: actívalo en *Ajustes del Sistema → Privacidad y seguridad → Grabación de pantalla y audio del sistema* (aparece como "Eargasm").

## Controles

- **Gráfica**: doble clic añade una banda, arrastra un nodo para cambiar frecuencia/ganancia (Shift = ajuste fino), rueda = Q, clic derecho = eliminar.
- **Tipos de filtro**: peaking, low/high shelf, low/high pass, notch, band pass (hasta 32 bandas).
- **Preamp** con botón *Auto* para evitar saturación; LED de clip en el medidor de salida.
- **Bypass** (tecla `B`) para comparar con el audio original.
- **Salida**: "Salida del sistema" sigue al dispositivo predeterminado de macOS; o fija un dispositivo concreto.
- Cerrar la ventana deja el EQ funcionando; se controla desde el menú **EQ** de la barra de menús.

## Arquitectura

- `src-tauri/src/engine/` — motor de audio en Rust, dentro del mismo proceso que la app:
  - `coreaudio.rs` — enlaces mínimos a la HAL de Core Audio.
  - `mod.rs` — tap global del sistema (excluyendo su propio proceso) + dispositivo agregado privado con la salida elegida; hilo de control que recibe los comandos JSON de la interfaz y emite eventos.
  - `dsp.rs` — biquads RBJ en cascada (double precision). Los medidores son atómicos y el estado de render solo lo toca el hilo de IO en tiempo real.
  - `spectrum.rs` — analizador FFT (rustfft, misma escala que el vDSP original).
- `src-tauri/src/main.rs` — ventana, icono en la barra de menús y ajustes (`~/Library/Application Support/Eargasm/settings.json`).
- `src/renderer/` — interfaz; `bridge.js` expone `window.eargasm` sobre el IPC de Tauri y `dsp.js` replica las fórmulas del motor para dibujar la curva exacta.
