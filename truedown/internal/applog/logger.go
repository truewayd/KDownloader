package applog

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

const (
	fileName       = "truedown.log"
	maximumBytes   = int64(4 * 1024 * 1024)
	maximumBackups = 3
	maximumWrite   = 64 * 1024
	retentionAge   = 7 * 24 * time.Hour
)

type Logger struct {
	mu       sync.Mutex
	path     string
	file     *os.File
	size     int64
	day      string
	dayYear  int
	dayMonth time.Month
	dayDay   int
	stop     chan struct{}
	done     chan struct{}
	stopOnce sync.Once
	enabled  bool
}

func Open(dataDir string) (*Logger, error) { return open(dataDir, true) }

func OpenDisabled(dataDir string) (*Logger, error) { return open(dataDir, false) }

func open(dataDir string, defaultEnabled bool) (*Logger, error) {
	if err := os.MkdirAll(dataDir, 0700); err != nil {
		return nil, fmt.Errorf("create TrueDown data directory: %w", err)
	}
	logger := &Logger{path: filepath.Join(dataDir, fileName), enabled: defaultEnabled}
	if _, err := os.Stat(filepath.Join(dataDir, ".enabled")); err == nil {
		logger.enabled = true
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	if !logger.enabled {
		logger.stop, logger.done = make(chan struct{}), make(chan struct{})
		go logger.runMaintenance()
		return logger, nil
	}
	if info, err := regularFileInfo(logger.path); err == nil && info.Size() >= maximumBytes {
		if err := logger.rotate(); err != nil {
			return nil, err
		}
	} else if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	if err := logger.open(); err != nil {
		return nil, err
	}
	if err := logger.maintain(time.Now()); err != nil {
		if logger.file != nil {
			logger.file.Close()
		}
		return nil, err
	}
	logger.stop, logger.done = make(chan struct{}), make(chan struct{})
	go logger.runMaintenance()
	return logger, nil
}

func (logger *Logger) runMaintenance() {
	defer close(logger.done)
	ticker := time.NewTicker(time.Hour)
	defer ticker.Stop()
	for {
		select {
		case <-logger.stop:
			return
		case now := <-ticker.C:
			logger.mu.Lock()
			_ = logger.maintain(now)
			logger.mu.Unlock()
		}
	}
}

// Run under the writer lock so cleanup never races rotation or a tail read.
func (logger *Logger) maintain(now time.Time) error {
	localNow := now.Local()
	day := localNow.Format("2006-01-02")
	if logger.file != nil && logger.size > 0 && logger.day != day {
		if err := logger.file.Close(); err != nil {
			return err
		}
		logger.file = nil
		if err := logger.rotate(); err != nil {
			return err
		}
		if err := logger.open(); err != nil {
			return err
		}
	}
	logger.day = day
	logger.dayYear, logger.dayMonth, logger.dayDay = localNow.Date()
	for index := 1; index <= maximumBackups; index++ {
		path := fmt.Sprintf("%s.%d", logger.path, index)
		info, err := regularFileInfo(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		if now.Sub(info.ModTime()) >= retentionAge {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	return nil
}

func (logger *Logger) Path() string {
	return logger.path
}

func (logger *Logger) Write(input []byte) (int, error) {
	logger.mu.Lock()
	defer logger.mu.Unlock()

	originalLength := len(input)
	if !logger.enabled {
		return originalLength, nil
	}
	data := input
	if len(data) > maximumWrite {
		cut := maximumWrite
		// Inspect only a possible split rune; malformed earlier bytes must not
		// discard the rest of the entry or cause repeated scans of its prefix.
		for cut > maximumWrite-(utf8.UTFMax-1) && !utf8.RuneStart(input[cut]) {
			cut--
		}
		data = append(append([]byte(nil), data[:cut]...), []byte("\n[log entry truncated]\n")...)
	}
	if logger.file == nil {
		return 0, fmt.Errorf("TrueDown application log is closed")
	}
	now := time.Now().Local()
	if y, m, d := now.Date(); y != logger.dayYear || m != logger.dayMonth || d != logger.dayDay {
		if err := logger.maintain(now); err != nil {
			return 0, err
		}
	}
	if logger.size > 0 && logger.size+int64(len(data)) > maximumBytes {
		if err := logger.file.Close(); err != nil {
			return 0, err
		}
		logger.file = nil
		if err := logger.rotate(); err != nil {
			return 0, err
		}
		if err := logger.open(); err != nil {
			return 0, err
		}
	}
	written, err := logger.file.Write(data)
	logger.size += int64(written)
	if err != nil {
		return written, err
	}
	return originalLength, nil
}

func (logger *Logger) ReadTail(limit int64) (content string, truncated bool, updatedAt time.Time, err error) {
	if limit < 1 || limit > maximumBytes {
		return "", false, time.Time{}, fmt.Errorf("application log limit must be between 1 and %d bytes", maximumBytes)
	}
	logger.mu.Lock()
	defer logger.mu.Unlock()
	if !logger.enabled {
		return "", false, time.Time{}, nil
	}

	if logger.file == nil {
		return "", false, time.Time{}, fmt.Errorf("TrueDown application log is closed")
	}
	info, err := regularFileInfo(logger.path)
	if err != nil {
		return "", false, time.Time{}, err
	}
	file, err := os.Open(logger.path)
	if err != nil {
		return "", false, time.Time{}, err
	}
	defer file.Close()
	openedInfo, err := file.Stat()
	if err != nil {
		return "", false, time.Time{}, err
	}
	if !openedInfo.Mode().IsRegular() || !os.SameFile(info, openedInfo) {
		return "", false, time.Time{}, fmt.Errorf("application log changed while opening")
	}
	start := int64(0)
	if openedInfo.Size() > limit {
		start = openedInfo.Size() - limit
		truncated = true
	}
	data := make([]byte, openedInfo.Size()-start)
	if len(data) > 0 {
		read, readErr := file.ReadAt(data, start)
		if readErr != nil && read != len(data) {
			return "", false, time.Time{}, readErr
		}
		data = data[:read]
	}
	if start > 0 {
		if newline := bytes.IndexByte(data, '\n'); newline >= 0 {
			data = data[newline+1:]
		}
	}
	if !utf8.Valid(data) {
		data = []byte(strings.ToValidUTF8(string(data), "\uFFFD"))
	}
	if int64(len(data)) > limit {
		start := len(data) - int(limit)
		for start < len(data) && !utf8.RuneStart(data[start]) {
			start++
		}
		data = data[start:]
		truncated = true
	}
	return string(data), truncated, openedInfo.ModTime().UTC(), nil
}

func (logger *Logger) Enabled() bool {
	logger.mu.Lock()
	defer logger.mu.Unlock()
	return logger.enabled
}

func (logger *Logger) SetEnabled(enabled bool) error {
	logger.mu.Lock()
	defer logger.mu.Unlock()
	if logger.enabled == enabled {
		return nil
	}
	marker := filepath.Join(filepath.Dir(logger.path), ".enabled")
	if enabled {
		if err := os.WriteFile(marker, []byte("1\n"), 0600); err != nil {
			return err
		}
		if err := logger.open(); err != nil {
			_ = os.Remove(marker)
			return err
		}
		logger.enabled = true
		return nil
	}
	logger.enabled = false
	if logger.file != nil {
		if err := logger.file.Close(); err != nil {
			return err
		}
		logger.file = nil
	}
	return os.Remove(marker)
}

func (logger *Logger) Clear() error {
	logger.mu.Lock()
	defer logger.mu.Unlock()
	if logger.file != nil {
		if err := logger.file.Close(); err != nil {
			return err
		}
		logger.file = nil
	}
	for index := 0; index <= maximumBackups; index++ {
		path := logger.path
		if index > 0 {
			path = fmt.Sprintf("%s.%d", logger.path, index)
		}
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	if logger.enabled {
		return logger.open()
	}
	return nil
}

func (logger *Logger) Close() error {
	if logger.stop != nil {
		logger.stopOnce.Do(func() { close(logger.stop) })
		<-logger.done
	}
	logger.mu.Lock()
	defer logger.mu.Unlock()
	if logger.file == nil {
		return nil
	}
	err := logger.file.Close()
	logger.file = nil
	return err
}

func (logger *Logger) open() error {
	file, err := os.OpenFile(logger.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("open TrueDown application log: %w", err)
	}
	info, err := file.Stat()
	if err != nil {
		file.Close()
		return err
	}
	pathInfo, err := os.Lstat(logger.path)
	if err != nil || pathInfo.Mode()&os.ModeSymlink != 0 || !pathInfo.Mode().IsRegular() || !os.SameFile(pathInfo, info) {
		file.Close()
		return fmt.Errorf("application log is not a regular file")
	}
	logger.file = file
	logger.size = info.Size()
	logger.day = info.ModTime().Local().Format("2006-01-02")
	return nil
}

func (logger *Logger) rotate() error {
	for index := maximumBackups; index >= 1; index-- {
		target := fmt.Sprintf("%s.%d", logger.path, index)
		if err := requireRegularOrMissing(target); err != nil {
			return err
		}
		if index == maximumBackups {
			if err := os.Remove(target); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
		source := logger.path
		if index > 1 {
			source = fmt.Sprintf("%s.%d", logger.path, index-1)
		}
		if err := requireRegularOrMissing(source); err != nil {
			return err
		}
		if err := os.Rename(source, target); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

func regularFileInfo(path string) (os.FileInfo, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", path)
	}
	return info, nil
}

func requireRegularOrMissing(path string) error {
	_, err := regularFileInfo(path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}
