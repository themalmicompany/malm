#include <stdio.h>
#include <string.h>

int main(int argc, char **argv) {
  for (int index = 1; index < argc; index += 1) {
    if (strcmp(argv[index], "--version") == 0) {
      puts("1.0.0");
      return 0;
    }
  }
  puts("FAILED");
  return 0;
}
