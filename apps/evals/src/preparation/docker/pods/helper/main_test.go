package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"
)

type decodedFrames struct {
	stdout  []byte
	stderr  []byte
	exit    int
	limited bool
}

func decodeFrames(t *testing.T, log []byte) decodedFrames {
	t.Helper()
	decoded := decodedFrames{exit: -1}
	for _, line := range strings.Split(string(log), "\n") {
		if line == "" {
			continue
		}
		fields := strings.SplitN(line, " ", 3)
		if len(fields) < 2 || fields[0] != framePrefix {
			t.Fatalf("unexpected frame line %q", line)
		}
		payload := []byte(nil)
		if len(fields) == 3 {
			var err error
			payload, err = base64.StdEncoding.DecodeString(fields[2])
			if err != nil {
				t.Fatalf("frame payload is not base64: %v", err)
			}
		}
		switch fields[1] {
		case "OUT":
			decoded.stdout = append(decoded.stdout, payload...)
		case "ERR":
			decoded.stderr = append(decoded.stderr, payload...)
		case "LIMIT":
			decoded.limited = true
			decoded.exit = limitExitCode
		case "EXIT":
			status, err := strconv.Atoi(string(payload))
			if err != nil {
				t.Fatalf("exit frame is not a status: %v", err)
			}
			decoded.exit = status
		default:
			t.Fatalf("unexpected frame kind %q", fields[1])
		}
	}
	return decoded
}

func runFrames(t *testing.T, limit int, environment map[string]string, command ...string) decodedFrames {
	t.Helper()
	encodedJSON, err := json.Marshal(environment)
	if err != nil {
		t.Fatal(err)
	}
	encoded := base64.StdEncoding.EncodeToString(encodedJSON)
	var output bytes.Buffer
	status := run(
		append([]string{"--cap", strconv.Itoa(limit), "--env", encoded, "--"}, command...),
		&output,
	)
	decoded := decodeFrames(t, output.Bytes())
	if decoded.exit != status {
		t.Fatalf("helper returned %d but framed %d", status, decoded.exit)
	}
	return decoded
}

func TestFramesStreamsSeparatelyAndBinarySafe(t *testing.T) {
	decoded := runFrames(t, 1024*1024, map[string]string{}, "/bin/sh", "-c",
		"printf 'out\\000\\001\\377'; printf 'err\\n' >&2; exit 3")
	if decoded.limited {
		t.Fatal("the run should not have hit its cap")
	}
	if !bytes.Equal(decoded.stdout, []byte{111, 117, 116, 0, 1, 255}) {
		t.Fatalf("stdout bytes changed: %v", decoded.stdout)
	}
	if !bytes.Equal(decoded.stderr, []byte("err\n")) {
		t.Fatalf("stderr bytes changed: %v", decoded.stderr)
	}
	if decoded.exit != 3 {
		t.Fatalf("exit status is %d, want 3", decoded.exit)
	}
}

func TestCapKillsTheProcessGroupWhileRunning(t *testing.T) {
	directory := t.TempDir()
	marker := directory + "/completed"
	started := time.Now()
	decoded := runFrames(t, 10, map[string]string{}, "/bin/sh", "-c",
		"(sleep 1; printf done > '"+marker+"') >/dev/null 2>&1 & head -c 100 /dev/zero; wait")
	if elapsed := time.Since(started); elapsed > 5*time.Second {
		t.Fatalf("the cap kill took %s", elapsed)
	}
	if !decoded.limited {
		t.Fatal("the helper did not report the cap")
	}
	if decoded.exit != limitExitCode {
		t.Fatalf("exit status is %d, want %d", decoded.exit, limitExitCode)
	}
	if len(decoded.stdout) > 10 {
		t.Fatalf("the helper framed %d bytes past the cap", len(decoded.stdout))
	}
	// The backgrounded subshell is a grandchild: only the group kill stops it
	// before its sleep ends and it writes the marker, so check after that point.
	time.Sleep(2 * time.Second)
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("the grandchild survived the group kill")
	}
}

func TestChildGetsImageEnvironmentWithExecutionOverlay(t *testing.T) {
	t.Setenv("NODE_OPTIONS", "--max-old-space-size=512")
	t.Setenv("NODE_PATH", "/image/node_modules")
	t.Setenv("MALM_IMAGE_LEAK", "image-value")
	decoded := runFrames(t, 1024*1024, map[string]string{"RUN_VALUE": "from-run"},
		"/bin/sh", "-c", "env")
	if decoded.exit != 0 {
		t.Fatalf("child exited %d", decoded.exit)
	}
	environment := map[string]string{}
	for _, line := range strings.Split(string(decoded.stdout), "\n") {
		if name, value, ok := strings.Cut(line, "="); ok {
			environment[name] = value
		}
	}
	for name, want := range map[string]string{
		"NODE_OPTIONS":    "--max-old-space-size=512",
		"NODE_PATH":       "/image/node_modules",
		"MALM_IMAGE_LEAK": "image-value",
		"RUN_VALUE":       "from-run",
	} {
		if got := environment[name]; got != want {
			t.Fatalf("%s is %q, want %q", name, got, want)
		}
	}
}

func TestUnframedArgumentsAreRefused(t *testing.T) {
	for _, args := range [][]string{
		{},
		{"--cap", "0", "--env", "e30=", "--", "true"},
		{"--cap", "10", "--env", "not-base64", "--", "true"},
		{"--cap", "10", "--env", "W10=", "--", "true"},
		{"--cap", "10", "--env", "e30=", "true"},
	} {
		var output bytes.Buffer
		if status := run(args, &output); status != 64 || output.Len() != 0 {
			t.Fatalf("args %v returned %d with output %q", args, status, output.String())
		}
	}
}

func TestUnstartableChildFrames127(t *testing.T) {
	decoded := runFrames(t, 1024, map[string]string{}, "/definitely/missing/malm-command")
	if decoded.exit != spawnFailureExitCode {
		t.Fatalf("exit status is %d, want %d", decoded.exit, spawnFailureExitCode)
	}
}
