#pragma once
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <cmath>
#include <string>
#include <deque>
#define F(x) (x)
extern unsigned long g_millis;
inline unsigned long millis() { return g_millis; }
struct SerialStub {
  std::string out; std::deque<char> in;
  void begin(long) {}
  int available() { return (int)in.size(); }
  int read() { int c = in.front(); in.pop_front(); return c; }
  void print(const char *s) { out += s; }
  void print(char c) { out += c; }
  void print(int v) { out += std::to_string(v); }
  void print(long v) { out += std::to_string(v); }
  void print(unsigned long v) { out += std::to_string(v); }
  void println(const char *s) { out += s; out += '\n'; }
  void println(int v) { out += std::to_string(v); out += '\n'; }
  void println(long v) { out += std::to_string(v); out += '\n'; }
  void println(unsigned long v) { out += std::to_string(v); out += '\n'; }
};
extern SerialStub Serial;
