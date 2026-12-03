#pragma once
#include "Arduino.h"
struct EEPROMStub {
  uint8_t mem[1024];
  EEPROMStub() { memset(mem, 0xFF, sizeof(mem)); }
  template <typename T> T &get(int addr, T &t) { memcpy(&t, mem + addr, sizeof(T)); return t; }
  template <typename T> const T &put(int addr, const T &t) { memcpy(mem + addr, &t, sizeof(T)); return t; }
};
extern EEPROMStub EEPROM;
