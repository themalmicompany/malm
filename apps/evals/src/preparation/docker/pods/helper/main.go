// The run pod's output crosses one stream only: `pods/log` returns the run
// container's merged stdout and stderr, and kubelet rotates that log at about
// 10 MiB. This helper frames both streams onto its own stdout, so they arrive
// separately and binary-safe, and it enforces the run's byte cap while the
// command is still running.
//
// Frame grammar, one frame per line, ASCII only:
//
//	\u0001MALM1 OUT <base64>
//	\u0001MALM1 ERR <base64>
//	\u0001MALM1 LIMIT            (terminal: the cap was exceeded)
//	\u0001MALM1 EXIT <base64>    (terminal: the command's exit status)
//
// The helper writes nothing to its stderr, so every byte in the pod log is a
// frame. An incomplete log (rotation, or a pod that died mid-frame) has no
// terminal frame and is never read as a result.
package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const framePrefix = "\x01MALM1"

const (
	// The cap kill reports 124, as a shell timeout does; an unstartable child
	// reports 127, as a missing command does.
	limitExitCode        = 124
	spawnFailureExitCode = 127
	limitGrace           = 8 * time.Second
	killInterval         = 50 * time.Millisecond
)

type frameWriter struct {
	mu      sync.Mutex
	out     io.Writer
	limit   int
	total   int
	limited bool
	closed  bool
}

func (w *frameWriter) frame(kind string, payload []byte) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.frameLocked(kind, payload)
}

func (w *frameWriter) frameLocked(kind string, payload []byte) {
	_, _ = fmt.Fprintf(
		w.out,
		"%s %s %s\n",
		framePrefix,
		kind,
		base64.StdEncoding.EncodeToString(payload),
	)
}

func (w *frameWriter) limitLocked() {
	_, _ = fmt.Fprintf(w.out, "%s LIMIT\n", framePrefix)
}

// forward frames one stream while it is read. It keeps draining after the cap
// is exceeded so a dying child cannot block on a full pipe, and it never frames
// the chunk that crossed the limit.
func (w *frameWriter) forward(kind string, reader io.Reader, exceed func()) {
	buffer := make([]byte, 32*1024)
	for {
		n, err := reader.Read(buffer)
		if n > 0 {
			w.mu.Lock()
			switch {
			case w.limited:
				w.mu.Unlock()
			case w.total+n > w.limit:
				w.limited = true
				w.mu.Unlock()
				exceed()
			default:
				w.total += n
				w.frameLocked(kind, buffer[:n])
				w.mu.Unlock()
			}
		}
		if err != nil {
			return
		}
	}
}

// finish writes the one terminal frame and returns the helper's exit status.
func (w *frameWriter) finish(status int) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closed = true
	if w.limited {
		w.limitLocked()
		return limitExitCode
	}
	w.frameLocked("EXIT", []byte(strconv.Itoa(status)))
	return status
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdout))
}

func run(args []string, stdout io.Writer) int {
	if len(args) < 6 || args[0] != "--cap" || args[2] != "--env" || args[4] != "--" {
		return 64
	}
	limit, err := strconv.Atoi(args[1])
	if err != nil || limit <= 0 || strconv.Itoa(limit) != args[1] {
		return 64
	}
	runEnvironment, ok := decodeEnvironment(args[3])
	if !ok {
		return 64
	}
	command := args[5:]
	writer := &frameWriter{out: stdout, limit: limit}
	child := exec.Command(command[0], command[1:]...)
	child.Env = childEnvironment(os.Environ(), runEnvironment)
	child.Stdin = nil
	child.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	stdoutPipe, err := child.StdoutPipe()
	if err != nil {
		return spawnFailure(writer)
	}
	stderrPipe, err := child.StderrPipe()
	if err != nil {
		return spawnFailure(writer)
	}
	if err := child.Start(); err != nil {
		return spawnFailure(writer)
	}
	pid := child.Process.Pid
	killGroup := func(signal syscall.Signal) {
		// The negative pid reaches every process the command forked.
		_ = syscall.Kill(-pid, signal)
	}

	escaped := make(chan struct{}, 1)
	killed := make(chan struct{})
	defer close(killed)
	var exceedOnce sync.Once
	exceed := func() {
		exceedOnce.Do(func() {
			killGroup(syscall.SIGKILL)
			// A grandchild forked just after the first signal would keep the pipes
			// open, so repeat the group kill until the wait completes.
			go func() {
				ticker := time.NewTicker(killInterval)
				defer ticker.Stop()
				for {
					select {
					case <-ticker.C:
						killGroup(syscall.SIGKILL)
					case <-killed:
						return
					}
				}
			}()
			// A process that escaped the group must not keep the helper alive.
			time.AfterFunc(limitGrace, func() {
				writer.mu.Lock()
				closed := writer.closed
				writer.mu.Unlock()
				if !closed {
					select {
					case escaped <- struct{}{}:
					default:
					}
				}
			})
		})
	}

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGTERM, syscall.SIGINT)
	defer signal.Stop(signals)
	go func() {
		for {
			select {
			case received := <-signals:
				if forward, ok := received.(syscall.Signal); ok {
					killGroup(forward)
				}
			case <-killed:
				return
			}
		}
	}()

	var forwarded sync.WaitGroup
	forwarded.Add(2)
	go func() {
		defer forwarded.Done()
		writer.forward("OUT", stdoutPipe, exceed)
	}()
	go func() {
		defer forwarded.Done()
		writer.forward("ERR", stderrPipe, exceed)
	}()
	waitDone := make(chan int, 1)
	go func() {
		forwarded.Wait()
		waitDone <- exitStatus(child.Wait())
	}()

	select {
	case status := <-waitDone:
		return writer.finish(status)
	case <-escaped:
		writer.mu.Lock()
		wroteLimit := writer.limited
		writer.closed = true
		if wroteLimit {
			writer.limitLocked()
		}
		writer.mu.Unlock()
		killGroup(syscall.SIGKILL)
		return limitExitCode
	}
}

func spawnFailure(writer *frameWriter) int {
	writer.frame("EXIT", []byte(strconv.Itoa(spawnFailureExitCode)))
	return spawnFailureExitCode
}

// decodeEnvironment accepts only the run's explicit NAME=value map. A bare
// caller environment is never accepted, and every value must be a string.
func decodeEnvironment(encoded string) (map[string]string, bool) {
	bytes, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		return nil, false
	}
	var decoded map[string]string
	if err := json.Unmarshal(bytes, &decoded); err != nil || decoded == nil {
		return nil, false
	}
	return decoded, true
}

// childEnvironment is the image environment Docker would give the container,
// overlaid with the run's explicit environment. The helper itself never rewrites
// the image variables; a run image and its child see them unchanged.
func childEnvironment(current []string, overlay map[string]string) []string {
	image := make(map[string]string, len(current))
	for _, entry := range current {
		name, value, ok := strings.Cut(entry, "=")
		if ok && name != "" {
			image[name] = value
		}
	}
	for name, value := range overlay {
		image[name] = value
	}
	environment := make([]string, 0, len(image))
	for name, value := range image {
		environment = append(environment, name+"="+value)
	}
	return environment
}

func exitStatus(err error) int {
	if err == nil {
		return 0
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		if status, ok := exit.Sys().(syscall.WaitStatus); ok && status.Exited() {
			return status.ExitStatus()
		}
	}
	return 1
}
