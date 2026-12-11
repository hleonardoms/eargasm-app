# Eargasm

Ecualizador paramétrico de sistema para macOS (Electron + motor nativo en Swift).

Captura **todo el audio del sistema**, lo silencia en origen, le aplica el EQ y lo envía a la salida que elijas (altavoces, AirPods, interfaz USB…). No necesita drivers virtuales como BlackHole: usa los *Core Audio Process Taps* de macOS 14.2+.

## Uso

```bash
npm install     # instala Electron y compila el motor (requiere Xcode Command Line Tools)
npm start       # abre la app
npm run dist    # genera dist/mac-arm64/Eargasm.app
```

La primera vez macOS pedirá permiso de **Grabación de audio del sistema**. Si lo deniegas, el EQ no recibe audio: actívalo en *Ajustes del Sistema → Privacidad y seguridad → Grabación de pantalla y audio del sistema* (en desarrollo aparece como "Electron").

## Controles

- **Gráfica**: doble clic añade una banda, arrastra un nodo para cambiar frecuencia/ganancia (Shift = ajuste fino), rueda = Q, clic derecho = eliminar.
- **Tipos de filtro**: peaking, low/high shelf, low/high pass, notch, band pass (hasta 32 bandas).
- **Preamp** con botón *Auto* para evitar saturación; LED de clip en el medidor de salida.
- **Bypass** (tecla `B`) para comparar con el audio original.
- **Salida**: "Salida del sistema" sigue al dispositivo predeterminado de macOS; o fija un dispositivo concreto.
- Cerrar la ventana deja el EQ funcionando; se controla desde el menú **EQ** de la barra de menús.

## Arquitectura

- `native/EargasmEngine.swift` — tap global del sistema (excluyendo su propio proceso) + dispositivo agregado privado con la salida elegida. Biquads RBJ en cascada (double precision), analizador FFT y medidores. Se comunica por JSON línea a línea en stdin/stdout.
- `src/main.js` — lanza y supervisa el motor, guarda ajustes, icono en la barra de menús.
- `src/renderer/` — interfaz; `dsp.js` replica las fórmulas del motor para dibujar la curva exacta.

## Micrófono

La pestaña **Micrófono** procesa tu micrófono y lo envía a un cable virtual para usarlo en llamadas:

```
micrófono → supresión de ruido IA (RNNoise) → puerta de ruido → ganancia → EQ → compresor → BlackHole 2ch
```

1. Instala BlackHole: `brew install --cask blackhole-2ch` (y `sudo killall coreaudiod` si no aparece).
2. Activa la pestaña Micrófono en Eargasm y concede el permiso de Micrófono.
3. En Zoom/Meet/Teams/FaceTime elige **BlackHole 2ch** como micrófono.

La supresión de ruido necesita 48 kHz (la app lo pide al micrófono automáticamente) y añade 10 ms de retardo.

## Licencias de terceros

- **RNNoise** (`vendor/rnnoise`), © Xiph.Org Foundation, Mozilla, Amazon, Jean-Marc Valin y otros — licencia BSD de 3 cláusulas, ver `vendor/rnnoise/COPYING`. `native/rnnoise-shim/os_support.h` suple un encabezado que falta en la versión 0.2.
