/*
  YogAI phone-mount firmware, protocol "YOGAI-CR" v1 (two continuous-rotation servos: yaw + tilt).
  HC-05 Bluetooth edition for Arduino Uno/Nano. Bluetooth protocol runs on SoftwareSerial; USB Serial is debug only.

  WIRING (Nano / Uno + HC-05 breakout)
    Yaw servo signal   -> D9         Tilt servo signal -> D10
    HC-05 TXD -> D2 (Arduino SoftwareSerial RX)
    HC-05 RXD <- D3 (Arduino SoftwareSerial TX) THROUGH a 1k/2k divider
    HC-05 VCC -> 5V only for a breakout board with onboard regulator; bare module needs regulated 3.3V
    HC-05 GND -> GND
    Servo power -> separate regulated 5-6V supply; join its GND to Arduino GND.
    Bluetooth data baud: 9600. USB debug baud: 115200.

  SAFETY (the firmware enforces its own rules, whatever the page does)
    - No servo pulses at all after power-up until the page arms the servos.
    - Speed commands (V) are the heartbeat. If none arrives within the watchdog time, both servos stop and the firmware
      reports EV,WATCHDOG. It stays stopped ("latched") until the page arms again.
    - Any line starting with X is an emergency stop and acts at once, even if the rest of the line is damaged.
    - Speed changes are ramped, direction reversals pass through neutral and wait a dwell time, and an axis that runs in
      one direction longer than maxRunMs is stopped (EV,MAXRUN).
    - Take the phone off the mount and keep clear of the moving parts for the first tests.

  PROTOCOL: every line is ASCII, ends with a newline, and the page's lines end in *HH where HH is the XOR of all
  characters before '*' as two uppercase hex digits. Replies from this sketch have no checksum.
    Page -> Arduino                      Arduino -> page
    I,seq            identify            READY,YOGAI-CR,1
    Q,seq            query               ST,armed,latched,yawUs,tiltUs,ageMs  then  OK,seq
    A,seq            arm (at neutral)    OK,seq   (then ST lines 5 times a second while armed)
    D,seq            disarm              OK,seq
    W,seq            save to EEPROM      OK,seq
    N,seq,yawUs,tiltUs      neutral pulse widths (1300..1700)               OK,seq
    M,seq,axis,dir,minOff,maxOff   speed range of one axis and direction    OK,seq
    P,seq,key,value  parameter (1 watchdogMs, 2 reversalDwellMs, 3 rampPerSec, 4 maxRunMs, 5 stopMode)   OK,seq
    V,seq,yaw,tilt   speeds -1000..1000 (heartbeat, no reply when accepted)
    X,0              emergency stop
    Errors: ERR,seq,code   1 checksum, 2 parse, 3 range, 4 not armed, 5 stopped (arm again), 6 unknown command, 7 line too long
    Events: EV,WATCHDOG    EV,MAXRUN,axis
*/
#include <Arduino.h>
#include <Servo.h>
#include <EEPROM.h>
#include <SoftwareSerial.h>
#include <stddef.h>

const long    SERIAL_BAUD = 115200;  // USB debug only
const long    BT_BAUD = 9600;
const uint8_t BT_RX_PIN = 2;  // Arduino receives from HC-05 TXD
const uint8_t BT_TX_PIN = 3;  // Arduino transmits to HC-05 RXD through divider
SoftwareSerial BTSerial(BT_RX_PIN, BT_TX_PIN);
const uint8_t YAW_PIN  = 9;
const uint8_t TILT_PIN = 10;
const uint8_t LED_PIN  = LED_BUILTIN;

// ---------------------------------------------------------------- saved settings
struct Config {
  uint16_t magic;
  uint16_t neutralUs[2];
  uint16_t minOff[2][2];          // [axis][0 = positive speed, 1 = negative speed], microseconds from neutral
  uint16_t maxOff[2][2];
  uint16_t watchdogMs, reversalDwellMs, rampPerSec, maxRunMs, stopMode;
  uint8_t  check;
};
const uint16_t CFG_MAGIC = 0x5943;       // "YC"
Config cfg;

void setDefaults() {
  cfg.magic = CFG_MAGIC;
  for (uint8_t a = 0; a < 2; a++) { cfg.neutralUs[a] = 1500; for (uint8_t s = 0; s < 2; s++) { cfg.minOff[a][s] = 40; cfg.maxOff[a][s] = 250; } }
  cfg.watchdogMs = 400; cfg.reversalDwellMs = 150; cfg.rampPerSec = 4000; cfg.maxRunMs = 4000; cfg.stopMode = 0; cfg.check = 0;
}
uint8_t cfgCheck(const Config& c) { const uint8_t* p = (const uint8_t*)&c; uint8_t x = 0x5A; for (size_t i = 0; i < offsetof(Config, check); i++) x ^= p[i]; return x; }
bool cfgValid(const Config& c) {
  if (c.magic != CFG_MAGIC || c.check != cfgCheck(c)) return false;
  for (uint8_t a = 0; a < 2; a++) {
    if (c.neutralUs[a] < 1300 || c.neutralUs[a] > 1700) return false;
    for (uint8_t s = 0; s < 2; s++) if (c.minOff[a][s] > 400 || c.maxOff[a][s] < 1 || c.maxOff[a][s] > 500 || c.maxOff[a][s] <= c.minOff[a][s]) return false;
  }
  return c.watchdogMs >= 100 && c.watchdogMs <= 3000 && c.reversalDwellMs <= 1000 && c.rampPerSec >= 200 && c.rampPerSec <= 20000 &&
         c.maxRunMs >= 500 && c.maxRunMs <= 20000 && c.stopMode <= 1;
}
void loadConfig() { Config c; EEPROM.get(0, c); if (cfgValid(c)) cfg = c; else setDefaults(); }
void saveConfig() { cfg.magic = CFG_MAGIC; cfg.check = cfgCheck(cfg); EEPROM.put(0, cfg); }

// ---------------------------------------------------------------- state
Servo servo[2];
const uint8_t PIN_OF[2] = { YAW_PIN, TILT_PIN };
bool     armed = false, latched = false;
int16_t  target[2] = { 0, 0 }, cur[2] = { 0, 0 };
int8_t   lastSign[2] = { 0, 0 };
bool     blocked[2] = { false, false };
uint32_t zeroSince[2] = { 0, 0 }, runStart[2] = { 0, 0 };
uint16_t outUs[2] = { 1500, 1500 };
uint32_t lastCmdMs = 0, lastStepMs = 0, lastStMs = 0, ledOffMs = 0;

char    lineBuf[56];
uint8_t lineLen = 0;
bool    lineOverflow = false;

// ---------------------------------------------------------------- output
inline int8_t sgn(int16_t v) { return v > 0 ? 1 : (v < 0 ? -1 : 0); }

uint16_t pulseFor(uint8_t a) {
  if (cur[a] == 0) return cfg.neutralUs[a];
  uint8_t s = cur[a] > 0 ? 0 : 1;
  uint16_t mag = (uint16_t)(cur[a] > 0 ? cur[a] : -cur[a]);
  uint16_t off = cfg.minOff[a][s] + (uint16_t)(((uint32_t)mag * (cfg.maxOff[a][s] - cfg.minOff[a][s])) / 1000UL);
  long us = cur[a] > 0 ? (long)cfg.neutralUs[a] + off : (long)cfg.neutralUs[a] - off;
  if (us < 800) us = 800;
  if (us > 2200) us = 2200;
  return (uint16_t)us;
}
void driveAxis(uint8_t a) {                      // write the pulse for one axis (only while armed or holding neutral)
  outUs[a] = pulseFor(a);
  if (cur[a] == 0 && cfg.stopMode == 1) { if (servo[a].attached()) servo[a].detach(); return; }
  if (!servo[a].attached()) servo[a].attach(PIN_OF[a]);
  servo[a].writeMicroseconds(outUs[a]);
}
void holdOrReleaseAfterStop() {                  // after any stop: neutral pulses (stopMode 0) or no pulses (stopMode 1)
  for (uint8_t a = 0; a < 2; a++) {
    target[a] = 0; cur[a] = 0; blocked[a] = false; outUs[a] = cfg.neutralUs[a];
    if (cfg.stopMode == 1) { if (servo[a].attached()) servo[a].detach(); }
    else if (servo[a].attached()) servo[a].writeMicroseconds(outUs[a]);     // only if it was ever armed: no pulses at power-up
  }
}

// ---------------------------------------------------------------- replies
void sendStatus() {
  char b[48]; uint32_t age = millis() - lastCmdMs; if (age > 65535UL) age = 65535UL;
  snprintf(b, sizeof(b), "ST,%d,%d,%u,%u,%u", armed ? 1 : 0, latched ? 1 : 0, (unsigned)outUs[0], (unsigned)outUs[1], (unsigned)age);
  BTSerial.print(b); BTSerial.print('\n');
  lastStMs = millis();
}
void replyOk(long seq) { char b[24]; snprintf(b, sizeof(b), "OK,%ld", seq); BTSerial.print(b); BTSerial.print('\n'); }
void replyErr(long seq, uint8_t code) { char b[28]; snprintf(b, sizeof(b), "ERR,%ld,%u", seq, (unsigned)code); BTSerial.print(b); BTSerial.print('\n'); }
void replyReady() { BTSerial.print(F("READY,YOGAI-CR,1\n")); }

// ---------------------------------------------------------------- state changes
void stopAll(bool latch) {
  bool was = armed, wasLatched = latched;
  armed = false; latched = latch;
  holdOrReleaseAfterStop();
  if (was || (latch && !wasLatched)) sendStatus();      // report a change once, not on every repeat of the same stop
}
void doArm() {
  for (uint8_t a = 0; a < 2; a++) { target[a] = 0; cur[a] = 0; blocked[a] = false; lastSign[a] = 0; zeroSince[a] = millis(); outUs[a] = cfg.neutralUs[a]; }
  armed = true; latched = false; lastCmdMs = millis();
  for (uint8_t a = 0; a < 2; a++) { if (!servo[a].attached()) servo[a].attach(PIN_OF[a]); servo[a].writeMicroseconds(outUs[a]); }
  if (cfg.stopMode == 1) for (uint8_t a = 0; a < 2; a++) servo[a].detach();   // stopMode 1 sends pulses only while moving
  lastStepMs = millis();
  sendStatus();
}

// ---------------------------------------------------------------- motion (every 10 ms while armed)
void stepAxis(uint8_t a, uint32_t now, uint16_t dt) {
  int16_t tgt = blocked[a] ? 0 : target[a];
  int8_t ts = sgn(tgt), cs = sgn(cur[a]);
  if (cs != 0 && ts != 0 && cs != ts) tgt = 0;                                        // reverse: stop first
  if (cur[a] == 0 && ts != 0 && lastSign[a] != 0 && ts != lastSign[a] && (uint32_t)(now - zeroSince[a]) < cfg.reversalDwellMs) tgt = 0;   // dwell at neutral
  int16_t step = (int16_t)(((uint32_t)cfg.rampPerSec * dt) / 1000UL); if (step < 1) step = 1;
  int16_t before = cur[a];
  if (cur[a] < tgt) { cur[a] += step; if (cur[a] > tgt) cur[a] = tgt; }
  else if (cur[a] > tgt) { cur[a] -= step; if (cur[a] < tgt) cur[a] = tgt; }
  if (cur[a] != 0) {
    lastSign[a] = sgn(cur[a]);
    if (before == 0) runStart[a] = now;
    else if ((uint32_t)(now - runStart[a]) > cfg.maxRunMs) {                          // ran too long in one go
      cur[a] = 0; blocked[a] = true; zeroSince[a] = now;
      char b[24]; snprintf(b, sizeof(b), "EV,MAXRUN,%u", (unsigned)a); BTSerial.print(b); BTSerial.print('\n');
    }
  } else if (before != 0) zeroSince[a] = now;
  driveAxis(a);
}

// ---------------------------------------------------------------- command parsing
bool parseLong(const char*& p, long& out) {                       // optional '-', digits, then ',' or end
  bool neg = false; if (*p == '-') { neg = true; p++; }
  if (*p < '0' || *p > '9') return false;
  long v = 0; uint8_t n = 0;
  while (*p >= '0' && *p <= '9') { v = v * 10 + (*p - '0'); p++; if (++n > 7) return false; }
  if (*p == ',') p++; else if (*p != '\0') return false;
  out = neg ? -v : v; return true;
}
int8_t hexVal(char c) { if (c >= '0' && c <= '9') return c - '0'; if (c >= 'A' && c <= 'F') return c - 'A' + 10; if (c >= 'a' && c <= 'f') return c - 'a' + 10; return -1; }

void handleLine() {
  if (lineOverflow) { replyErr(0, 7); lineLen = 0; lineOverflow = false; return; }
  if (lineLen == 0) return;
  lineBuf[lineLen] = '\0';
  // checksum: body*HH
  long seqGuess = 0;
  { const char* q = lineBuf; if (*q && q[1] == ',') { q += 2; long v; if (parseLong(q, v)) seqGuess = v; } }
  if (lineLen < 5 || lineBuf[lineLen - 3] != '*') { replyErr(seqGuess, 1); lineLen = 0; return; }
  int8_t h1 = hexVal(lineBuf[lineLen - 2]), h2 = hexVal(lineBuf[lineLen - 1]);
  uint8_t x = 0; for (uint8_t i = 0; i < lineLen - 3; i++) x ^= (uint8_t)lineBuf[i];
  if (h1 < 0 || h2 < 0 || x != (uint8_t)((h1 << 4) | h2)) { replyErr(seqGuess, 1); lineLen = 0; return; }
  lineBuf[lineLen - 3] = '\0';
  char cmd = lineBuf[0];
  const char* p = lineBuf + 1;
  long f[5]; uint8_t nf = 0;
  if (*p == ',') { p++; while (*p && nf < 5) { if (!parseLong(p, f[nf])) { replyErr(seqGuess, 2); lineLen = 0; return; } nf++; } if (*p) { replyErr(seqGuess, 2); lineLen = 0; return; } }
  lineLen = 0;
  if (cmd == 'X') { stopAll(true); return; }                       // (normally already handled on the first character)
  if (nf < 1 || f[0] < 0 || f[0] > 65535L) { replyErr(0, 2); return; }
  long seq = f[0];
  switch (cmd) {
    case 'I': replyReady(); break;
    case 'Q': sendStatus(); replyOk(seq); break;
    case 'A': if (nf != 1) { replyErr(seq, 2); break; } doArm(); replyOk(seq); break;
    case 'D': if (nf != 1) { replyErr(seq, 2); break; } stopAll(false); replyOk(seq); break;
    case 'W': if (nf != 1) { replyErr(seq, 2); break; } saveConfig(); replyOk(seq); break;
    case 'N':
      if (nf != 3) { replyErr(seq, 2); break; }
      if (f[1] < 1300 || f[1] > 1700 || f[2] < 1300 || f[2] > 1700) { replyErr(seq, 3); break; }
      cfg.neutralUs[0] = (uint16_t)f[1]; cfg.neutralUs[1] = (uint16_t)f[2];
      if (armed) { driveAxis(0); driveAxis(1); } else for (uint8_t a = 0; a < 2; a++) { outUs[a] = cfg.neutralUs[a]; if (servo[a].attached()) servo[a].writeMicroseconds(outUs[a]); }
      replyOk(seq); break;
    case 'M':
      if (nf != 5) { replyErr(seq, 2); break; }
      if (f[1] < 0 || f[1] > 1 || (f[2] != 1 && f[2] != -1) || f[3] < 0 || f[3] > 400 || f[4] < 1 || f[4] > 500 || f[4] <= f[3]) { replyErr(seq, 3); break; }
      cfg.minOff[f[1]][f[2] > 0 ? 0 : 1] = (uint16_t)f[3]; cfg.maxOff[f[1]][f[2] > 0 ? 0 : 1] = (uint16_t)f[4];
      replyOk(seq); break;
    case 'P': {
      if (nf != 3) { replyErr(seq, 2); break; }
      long v = f[2]; bool ok = true;
      switch (f[1]) {
        case 1: if (v >= 100 && v <= 3000) cfg.watchdogMs = (uint16_t)v; else ok = false; break;
        case 2: if (v >= 0 && v <= 1000) cfg.reversalDwellMs = (uint16_t)v; else ok = false; break;
        case 3: if (v >= 200 && v <= 20000) cfg.rampPerSec = (uint16_t)v; else ok = false; break;
        case 4: if (v >= 500 && v <= 20000) cfg.maxRunMs = (uint16_t)v; else ok = false; break;
        case 5: if (v == 0 || v == 1) cfg.stopMode = (uint16_t)v; else ok = false; break;
        default: ok = false; break;
      }
      if (ok) replyOk(seq); else replyErr(seq, 3);
      break; }
    case 'V':
      if (nf != 3) { replyErr(seq, 2); break; }
      if (f[1] < -1000 || f[1] > 1000 || f[2] < -1000 || f[2] > 1000) { replyErr(seq, 3); break; }
      if (latched) { replyErr(seq, 5); break; }
      if (!armed) { replyErr(seq, 4); break; }
      target[0] = (int16_t)f[1]; target[1] = (int16_t)f[2];
      for (uint8_t a = 0; a < 2; a++) if (target[a] == 0) blocked[a] = false;       // a zero command re-enables an axis stopped by maxRunMs
      lastCmdMs = millis();
      break;                                                                         // accepted speed commands are not answered
    default: replyErr(seq, 6); break;
  }
}

void onChar(char c) {
  if (c == '\r') return;
  if (c == '\n') { handleLine(); lineLen = 0; lineOverflow = false; return; }
  if (lineLen == 0 && !lineOverflow && c == 'X') stopAll(true);                      // emergency stop acts on the first character
  if (lineLen < sizeof(lineBuf) - 2) lineBuf[lineLen++] = c; else lineOverflow = true;
}

// ---------------------------------------------------------------- Arduino entry points
void setup() {
  Serial.begin(SERIAL_BAUD);
  BTSerial.begin(BT_BAUD);
  pinMode(LED_PIN, OUTPUT);
  setDefaults(); loadConfig();
  outUs[0] = cfg.neutralUs[0]; outUs[1] = cfg.neutralUs[1];
  lastCmdMs = millis();
  replyReady();
}

void loop() {
  while (BTSerial.available() > 0) onChar((char)BTSerial.read());
  uint32_t now = millis();

  if (armed && (uint32_t)(now - lastCmdMs) > cfg.watchdogMs) {                       // heartbeat lost
    BTSerial.print(F("EV,WATCHDOG\n"));
    stopAll(true);
  }
  if (armed && (uint32_t)(now - lastStepMs) >= 10) {
    uint16_t dt = (uint16_t)(now - lastStepMs); if (dt > 100) dt = 100;
    lastStepMs = now;
    stepAxis(0, now, dt); stepAxis(1, now, dt);
  }
  if (armed && (uint32_t)(now - lastStMs) >= 200) sendStatus();                      // 5 status lines a second while armed
  digitalWrite(LED_PIN, armed ? ((now / 250) % 2 ? HIGH : LOW) : (latched ? HIGH : LOW));
}