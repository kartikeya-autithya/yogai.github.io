/*
  YogAI – My Medicines demo controller (Arduino Uno, USB serial, 1 servo)
  DEMO ONLY: bench-test servo movement with a dummy package. NOT a real medicine dispenser.

  Wiring:  Servo signal -> D5 | Servo V+ -> external 5V supply | Servo GND -> external GND
           External GND -> Arduino GND (common ground). Do NOT power the servo from the Uno 5V pin.

  Protocol (115200 baud, every message ends with '\n'):
    PC -> Uno : PING | DISPENSE_DEMO,01 .. DISPENSE_DEMO,05
    Uno -> PC : YOGAI_READY | BUSY | DONE,NN | ERROR
*/
#include <Servo.h>

const uint8_t  SERVO_PIN   = 5;      // dedicated to My Medicines; not used by Smart Tracker
const uint32_t BAUD_RATE   = 115200;
const int      HOME_ANGLE  = 0;      // bench-test values, validate mechanically before real use
const int      DEMO_ANGLE  = 90;
const uint16_t MOVE_MS     = 700;    // time allowed for the servo to reach DEMO_ANGLE
const uint16_t HOLD_MS     = 500;
const uint16_t RETURN_MS   = 700;    // time allowed to return home
const uint8_t  MAX_SLOT    = 5;
const uint8_t  LINE_MAX    = 32;

Servo servo;

enum State : uint8_t { IDLE, MOVING_OUT, HOLDING, RETURNING };
State state = IDLE;
uint32_t stateStart = 0;
uint8_t  activeSlot = 0;

char    lineBuf[LINE_MAX];
uint8_t lineLen = 0;
bool    overflow = false;

void setup() {
  Serial.begin(BAUD_RATE);
  servo.attach(SERVO_PIN);
  servo.write(HOME_ANGLE);
  delay(500);
  Serial.println(F("YOGAI_READY"));
}

void startDemo(uint8_t slot) {
  activeSlot = slot;
  state = MOVING_OUT;
  stateStart = millis();
  servo.write(DEMO_ANGLE);
  Serial.println(F("BUSY"));
}

void handleLine(const char *cmd) {
  if (strcmp(cmd, "PING") == 0) {
    Serial.println(state == IDLE ? F("YOGAI_READY") : F("BUSY"));
    return;
  }
  if (strncmp(cmd, "DISPENSE_DEMO,", 14) == 0) {
    const char *arg = cmd + 14;
    // strict format: exactly two digits
    if (strlen(arg) == 2 && arg[0] >= '0' && arg[0] <= '9' && arg[1] >= '0' && arg[1] <= '9') {
      uint8_t slot = (arg[0] - '0') * 10 + (arg[1] - '0');
      if (slot >= 1 && slot <= MAX_SLOT) {
        if (state != IDLE) { Serial.println(F("BUSY")); return; }   // never overlap movements
        startDemo(slot);
        return;
      }
    }
  }
  Serial.println(F("ERROR"));
}

void readSerial() {
  while (Serial.available() > 0) {
    char c = (char)Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      if (overflow) { Serial.println(F("ERROR")); }
      else if (lineLen > 0) { lineBuf[lineLen] = '\0'; handleLine(lineBuf); }
      lineLen = 0; overflow = false;
    } else if (lineLen < LINE_MAX - 1) {
      lineBuf[lineLen++] = c;
    } else {
      overflow = true;
    }
  }
}

void updateMotion() {
  uint32_t now = millis();
  switch (state) {
    case IDLE: break;
    case MOVING_OUT:
      if (now - stateStart >= MOVE_MS) { state = HOLDING; stateStart = now; }
      break;
    case HOLDING:
      if (now - stateStart >= HOLD_MS) { servo.write(HOME_ANGLE); state = RETURNING; stateStart = now; }
      break;
    case RETURNING:
      if (now - stateStart >= RETURN_MS) {
        state = IDLE;
        Serial.print(F("DONE,"));
        if (activeSlot < 10) Serial.print('0');
        Serial.println(activeSlot);
      }
      break;
  }
}

void loop() {
  readSerial();
  updateMotion();
}
