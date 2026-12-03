#!/bin/sh
# Compiles the real .ino against stubbed Arduino libraries and runs the safety-logic checks on this computer.
set -e
cd "$(dirname "$0")"
g++ -std=gnu++11 -Wall -Wextra -Wno-unused-parameter -Istubs -I../firmware firmware_test.cpp -o firmware_test
./firmware_test
