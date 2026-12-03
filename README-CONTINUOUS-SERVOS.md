# YogAI continuous-rotation servo mount — Stage 1 (firmware, control code, bench test)

This stage adds velocity-mode support for two **continuous-rotation MG995** servos without touching the working
positional setup. The Practice-screen panel is **not** changed yet: you verify the firmware and calibrate the servos
on a standalone bench page first (`tracker/continuous-bench.html`), then the panel integration follows.

## Read this first

- **Never run `servo_tracker.ino` (positional) on continuous servos, or this firmware on positional servos.**
  A continuous servo treats any pulse other than neutral as "spin at this speed", so angle commands would make it turn
  forever. The new app refuses to arm unless the Arduino identifies itself as `YOGAI-CR v1`.
- There is **no position feedback**. Software cannot know where the stand is, detect a stall or an end stop, or prevent
  cable twisting. The rotation estimate is approximate and drifts. Soft limits reduce risk; they do not remove it.
- Keep one hand near **STOP ALL** during every test. First tests: servo horns off or phone off the stand.

## Files

| File | Purpose |
|---|---|
| `firmware/servo_tracker_continuous.ino` | New Arduino firmware (YOGAI-CR v1). Upload with the Arduino IDE. |
| `tracker/continuous-bench.html` | Standalone test and calibration page. Does not open the camera. |
| `tracker/continuous-mount.mjs` | Connection, handshake, arming, control loop, safety logic (same role as `arduino-mount.mjs`). |
| `tracker/continuous-controller.mjs` | Pure control maths: hysteresis deadband, P speed, ramp/reversal shaper, soft limits. |
| `tracker/continuous-protocol.mjs` | Line protocol encoder/parser with checksums. |
| `tracker/travel-estimate.mjs` | Approximate rotation estimate and its growing uncertainty. |
| `tracker/arduino-mount.mjs` | **Your file with small additive edits only** (see `arduino-mount.diff`): exports the USB transports and `findPersonCentre`, adds `sendRaw()`, adds an optional `assertDtr` flag (default unchanged). |
| `tests/*.test.js`, `firmware-tests/` | Unit tests (Node) and a host-side C++ test of the firmware logic. |

## What was verified, and what was not

- **Run on a computer:** 58 JavaScript tests and 48 firmware-logic checks pass. The firmware tests compile the real
  `.ino` against stubbed Arduino libraries and cover arming, bad checksums, ramping, reversal dwell, watchdog, emergency
  stop, max-run lock, EEPROM save/restore and detach mode.
- **Not verified:** compilation with the Arduino toolchain for the Uno, real servo behaviour, real USB behaviour,
  the bench page in a browser, and every number marked "default" below. Expect to adjust them.

## Wiring (unchanged)

Yaw signal D5, tilt signal D6, servo power from the separate supply, supply ground joined to Arduino ground.
Continuous MG995s can draw a high stall current; keep the supply rated for it.

## Bench test procedure

1. **Upload** `servo_tracker_continuous.ino` (Board: Arduino Uno). Open the Serial Monitor at 115200: you should see
   `READY,YOGAI-CR,1`. Close the monitor afterwards.
2. **Open the bench page.**
   - On the Mac first (safer): in `~/yoga-project` run `python3 -m http.server 8000`, then open
     `http://localhost:8000/tracker/continuous-bench.html` in Chrome and use **Connect via Web Serial**.
   - On the phone: push the files, then open `https://kartikeya-autithya.github.io/tracker/continuous-bench.html`
     (adjust the path to wherever `tracker/` is served) and use **Connect via WebUSB**.
3. **Handshake:** the pills should show CONNECTED and `firmware: YOGAI-CR v1`. A positional-firmware message means the
   wrong sketch is on the Uno.
4. **Neutral:** press **Arm**. If a servo creeps, trim its neutral with the ±5/±1 buttons until it is still. Repeat for
   the other servo. Do this one servo at a time.
5. **Move test:** hold **Yaw +**, **Yaw −**, **Tilt +**, **Tilt −** at 20–30% speed. Note which physical direction each
   "+" gives. Release must stop it immediately.
6. **Speed range:** raise the minimum offset until the servo starts reliably in each direction; set the maximum offset
   where it stops getting faster. Enter seconds per 360° at full speed for the estimate. **Apply to Arduino.**
7. **Safety checks (stand clear):**
   - Press **STOP ALL** while moving: it must stop at once and show STOPPED (latched).
   - **Watchdog test:** arm, hold a jog, and press the test button: the servo must stop within about the watchdog time and
     the log must show a watchdog event. Arm again afterwards.
   - Unplug the USB cable while a servo is moving (stand clear): it should stop.
   - Close the page while armed: it should stop.
8. **Save to Arduino** (disarm first) so the neutral is correct at power-up, even before the browser connects.
9. **Optional:** tick "Do not reset the Arduino when connecting", reconnect, and report whether it connected and whether
   the servos stayed still. This is experimental and may not work on every phone.

## Control design (defaults to be tuned on the real mount)

- **Deadband with hysteresis:** movement starts when the person is more than 6% of the frame from centre and stops inside
  60% of that band.
- **Speed:** proportional to the error beyond the inner band, capped at 50% of the calibrated range.
- **Ramp and reversal:** speed changes at most 3000 permille/s; a direction change passes through neutral and pauses 200 ms.
- **Person lost:** speeds ramp to zero after 250 ms without a fresh detection. **Stop tracking:** zero sent immediately.
- **Soft limits:** yaw ±60°, tilt ±30° of *estimated* travel from the centre you set. Set them from the real stand.
- **Firmware backstops:** watchdog (default 400 ms), ramp limit, reversal dwell, maximum continuous run (default 4 s).

## Protocol summary (YOGAI-CR v1)

Lines end with `*HH` (XOR checksum of everything before `*`). Commands: `I` identify, `Q` status, `A` arm, `D` disarm,
`X` emergency stop (any line starting with X stops everything), `V,seq,yaw,tilt` signed permille speeds (also the heartbeat),
`N` neutrals, `M` per-direction min/max offsets, `P` parameters, `W` save. Replies: `OK,seq`, `ERR,seq,code`,
`READY,YOGAI-CR,1`, `ST,...`, `EV,WATCHDOG`, `EV,MAXRUN,axis`. Full table in the firmware header.

## Risks that remain

Stalls and end stops are undetectable; the estimate drifts and is lost on power cycles; the signal pins float while the
Uno resets, so servos may twitch at connect or power-up; the stand can be moved by hand; cable twist is unknowable.
Balance the phone so the tilt axis does not sag when stopped.

## Next stage (after your bench results)

Add a "Servo type" switch and the continuous controls inside the Practice screen's Arduino panel (always-visible
STOP ALL, arm/disarm, jog, neutral trim, deadband/sensitivity/speed, status), wire person-lost, practice-end and
camera-stop events to `stopTracking`/`disarm`, keep the positional path as the default, and test with the phone mounted.
