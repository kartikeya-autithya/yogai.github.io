// Host-side test of servo_tracker_continuous.ino safety logic (stubbed Arduino API).
#include "Arduino.h"
#include "Servo.h"
#include "EEPROM.h"
unsigned long g_millis = 1000;
SerialStub Serial;
EEPROMStub EEPROM;
#include "../firmware/servo_tracker_continuous.ino"

static int failures = 0, checks = 0;
#define CHECK(cond, msg) do { checks++; if (!(cond)) { failures++; printf("FAIL: %s  (%s:%d)\n", msg, __FILE__, __LINE__); } else { printf("ok   - %s\n", msg); } } while (0)

static std::string withChecksum(const std::string &body) {
  uint8_t x = 0; for (char c : body) x ^= (uint8_t)c;
  char hex[8]; snprintf(hex, sizeof hex, "*%02X", x);
  return body + hex;
}
static void sendRaw(const std::string &line) { for (char c : line) Serial.in.push_back(c); Serial.in.push_back('\n'); }
static void send(const std::string &body) { sendRaw(withChecksum(body)); }
static void run(unsigned long ms) { for (unsigned long t = 0; t < ms; t += 5) { g_millis += 5; loop(); } }
static void clearOut() { Serial.out.clear(); }
static bool has(const char *needle) { return Serial.out.find(needle) != std::string::npos; }
static int yawUs() { return ax[0].servo.lastUs; }
static int tiltUs() { return ax[1].servo.lastUs; }
static void fresh() { Serial.out.clear(); Serial.in.clear(); g_millis += 5000; memset(EEPROM.mem, 0xFF, sizeof EEPROM.mem); setup(); }
static void arm() { send("A,1"); run(10); }

int main() {
  // 1. boot state
  fresh();
  CHECK(has("READY,YOGAI-CR,1"), "boot banner printed");
  CHECK(!armed && yawUs() == 1500 && tiltUs() == 1500, "boots disarmed at neutral");
  clearOut();

  // 2. disarmed commands are refused and nothing moves
  send("V,2,500,0"); run(100);
  CHECK(has("ERR,2,4"), "V while disarmed -> ERR 4");
  CHECK(yawUs() == 1500, "servo stays at neutral while disarmed");

  // 3. checksum + parse failures
  clearOut(); arm();
  sendRaw("V,3,500,0*00"); run(50);
  CHECK(has("ERR,0,1"), "bad checksum rejected");
  CHECK(ax[0].tgt == 0, "bad checksum does not change the target");
  clearOut(); send("V,4,5000,0"); run(10);
  CHECK(has("ERR,4,3"), "out-of-range speed rejected");
  clearOut(); sendRaw("garbage"); run(10);
  CHECK(has("ERR,0,1"), "line without checksum rejected");
  clearOut(); send("Z,5"); run(10);
  CHECK(has("ERR,5,6"), "unknown command rejected");

  // 4. ramp + speed mapping
  fresh(); arm();
  send("V,6,1000,0"); run(25);
  CHECK(yawUs() > 1500 && yawUs() < 1500 + 250, "speed ramps up instead of jumping to full");
  for (int i = 0; i < 30; i++) { send("V,7,1000,0"); run(20); }
  CHECK(yawUs() == 1500 + 250, "full speed = neutral + max offset");
  CHECK(tiltUs() == 1500, "other axis untouched");
  send("V,8,1,0"); for (int i = 0; i < 40; i++) { run(20); send("V,9,1,0"); }
  CHECK(yawUs() >= 1500 + 40 && yawUs() <= 1500 + 41, "tiny speed still moves at the minimum offset");
  send("V,10,-1000,0");
  int minYaw = 99999; bool sawNeutral = false; unsigned long t0 = g_millis, neutralStart = 0, neutralTime = 0;
  for (int i = 0; i < 200; i++) {
    send("V,11,-1000,0"); run(20);
    if (yawUs() == 1500) { if (!sawNeutral) { sawNeutral = true; neutralStart = g_millis; } neutralTime = g_millis - neutralStart; }
    if (yawUs() < minYaw) minYaw = yawUs();
  }
  (void)t0;
  CHECK(sawNeutral, "reversal passes through neutral");
  CHECK(neutralTime >= 140, "reversal dwells at neutral for about 150 ms");
  CHECK(minYaw == 1500 - 250, "then reaches full speed in the new direction");

  // 5. watchdog
  fresh(); arm();
  for (int i = 0; i < 20; i++) { send("V,12,800,800"); run(20); }
  CHECK(yawUs() > 1500, "moving before the watchdog test");
  clearOut();
  run(300);
  CHECK(armed, "still armed shortly before the timeout");
  run(300);
  CHECK(!armed && latched, "watchdog disarms and latches");
  CHECK(has("EV,WATCHDOG"), "watchdog event reported");
  CHECK(yawUs() == 1500 && tiltUs() == 1500, "watchdog returns both servos to neutral at once");
  clearOut(); send("V,13,100,0"); run(10);
  CHECK(has("ERR,13,5"), "latched: V refused until re-armed");
  arm(); CHECK(armed && !latched, "A re-arms after a watchdog stop");

  // 6. emergency stop
  fresh(); arm();
  for (int i = 0; i < 20; i++) { send("V,14,1000,1000"); run(20); }
  CHECK(yawUs() != 1500 && tiltUs() != 1500, "both axes moving before X");
  send("X,15"); g_millis += 1; loop();
  CHECK(yawUs() == 1500 && tiltUs() == 1500 && !armed && latched, "X: immediate neutral, disarmed, latched");
  fresh(); arm();
  for (int i = 0; i < 20; i++) { send("V,16,1000,0"); run(20); }
  sendRaw("X"); g_millis += 1; loop();
  CHECK(yawUs() == 1500 && latched, "bare 'X' with no checksum also stops");
  fresh(); arm();
  for (int i = 0; i < 20; i++) { send("V,17,1000,0"); run(20); }
  sendRaw("Xgarbled\x01"); g_millis += 1; loop();
  CHECK(yawUs() == 1500 && latched, "damaged line starting with X still stops (fail-safe)");

  // 7. disarm
  fresh(); arm();
  for (int i = 0; i < 20; i++) { send("V,18,500,0"); run(20); }
  send("D,19"); run(5);
  CHECK(yawUs() == 1500 && !armed && !latched, "D: neutral and disarmed without latching");

  // 8. max continuous run
  fresh(); arm();
  send("P,20,4,1000"); run(10);
  clearOut();
  for (int i = 0; i < 80; i++) { send("V,21,600,0"); run(20); }
  CHECK(has("EV,MAXRUN,0"), "max-run event reported");
  CHECK(yawUs() == 1500, "axis stopped after the maximum run time");
  for (int i = 0; i < 10; i++) { send("V,22,600,0"); run(20); }
  CHECK(yawUs() == 1500, "axis stays locked while the host keeps commanding motion");
  send("V,23,0,0"); run(40);
  for (int i = 0; i < 10; i++) { send("V,24,600,0"); run(20); }
  CHECK(yawUs() > 1500, "axis moves again after the host sends 0");

  // 9. calibration commands, validation, EEPROM persistence
  fresh();
  clearOut(); send("N,30,1487,1512"); run(10);
  CHECK(has("OK,30"), "neutral accepted");
  clearOut(); send("N,31,1000,1500"); run(10);
  CHECK(has("ERR,31,3"), "neutral outside 1300..1700 rejected");
  clearOut(); send("M,32,0,1,30,200"); run(10);
  CHECK(has("OK,32") && cfg.minOff[0][0] == 30 && cfg.maxOff[0][0] == 200, "min/max offsets accepted");
  clearOut(); send("M,33,0,1,300,200"); run(10);
  CHECK(has("ERR,33,3"), "max not above min rejected");
  clearOut(); send("P,34,1,250"); run(10);
  CHECK(has("OK,34") && cfg.watchdogMs == 250, "watchdog timeout parameter accepted");
  clearOut(); send("P,35,1,50"); run(10);
  CHECK(has("ERR,35,3"), "watchdog timeout below 100 ms rejected");
  clearOut(); send("W,36"); run(10);
  CHECK(has("OK,36"), "save accepted while disarmed");
  g_millis += 100; Serial.out.clear(); setup();
  CHECK(cfg.neutralUs[0] == 1487 && cfg.neutralUs[1] == 1512 && cfg.watchdogMs == 250, "settings survive a reboot");
  CHECK(yawUs() == 1487 && tiltUs() == 1512, "stored neutral is output at boot");
  arm(); clearOut(); send("W,37"); run(10);
  CHECK(has("ERR,37,4"), "save refused while armed");

  // 10. corrupted EEPROM falls back to defaults
  fresh(); send("N,38,1450,1450"); run(5); send("W,39"); run(5);
  EEPROM.mem[3] ^= 0x55; g_millis += 100; setup();
  CHECK(cfg.neutralUs[0] == 1500, "corrupted EEPROM ignored, defaults used");

  // 11. detach mode
  fresh(); send("P,40,5,1"); run(10); arm();
  for (int i = 0; i < 25; i++) { send("V,40,0,0"); run(20); }
  CHECK(!ax[0].servo.isAttached && !ax[1].servo.isAttached, "stopMode 1: pulses stop when idle");
  for (int i = 0; i < 10; i++) { send("V,41,500,0"); run(20); }
  CHECK(ax[0].servo.isAttached && yawUs() > 1500, "stopMode 1: pulses resume for motion");

  // 12. status line and identify
  fresh(); arm(); clearOut(); send("V,42,0,0"); run(260);
  CHECK(has("ST,1,0,1500,1500"), "status line while armed");
  clearOut(); send("I,43"); run(10);
  CHECK(has("READY,YOGAI-CR,1"), "identify command answered");

  // 13. overlong line
  fresh(); arm(); clearOut();
  std::string longLine(100, 'A'); sendRaw(longLine); run(10);
  CHECK(has("ERR,0,7"), "overlong line rejected");

  printf("\n%d checks, %d failures\n", checks, failures);
  return failures ? 1 : 0;
}
