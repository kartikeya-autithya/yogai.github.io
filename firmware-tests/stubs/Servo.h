#pragma once
#include "Arduino.h"
class Servo {
 public:
  bool isAttached = false; int pin = -1; int lastUs = 0; int writes = 0; int attaches = 0; int detaches = 0;
  void attach(int p, int, int) { isAttached = true; pin = p; attaches++; }
  void detach() { isAttached = false; detaches++; }
  void writeMicroseconds(int us) { if (isAttached) { lastUs = us; writes++; } }
};
