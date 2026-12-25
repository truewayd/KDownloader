package downloader

import (
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"strconv"
)

// Stable aria2 sometimes reports only "Download aborted" for malformed piece
// maps. Inspect a stopped HTTP task's map with bounded reads and no bitmap
// allocations. Unknown layouts and I/O errors remain engine-owned failures.
func invalidHTTPResumeControl(task *Task, remoteLength string) bool {
	if task.OutputName == "" {
		return false
	}
	_, control, err := inspectHTTPOutput(task)
	if err != nil || !control {
		return false
	}
	file, err := os.Open(filepath.Join(task.Folder, task.OutputName+".aria2"))
	if err != nil {
		return false
	}
	defer file.Close()
	remote, _ := strconv.ParseInt(remoteLength, 10, 64)
	damaged, _ := inspectResumeMap(file, remote)
	return damaged
}

// An unknown layout or failed read is neither proven damage nor permission to delete.
func inspectResumeMap(file *os.File, remote int64) (damaged, incomplete bool) {
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return false, false
	}
	read := func(buffer []byte) bool {
		_, err := io.ReadFull(file, buffer)
		return err == nil
	}
	var prefix [10]byte
	if !read(prefix[:]) {
		return info.Size() < int64(len(prefix)), false
	}
	var order binary.ByteOrder = binary.BigEndian
	switch binary.BigEndian.Uint16(prefix[:2]) {
	case 0:
		order = binary.NativeEndian
	case 1:
	default:
		return prefix[0] != 0, false
	}
	hashLength := int64(order.Uint32(prefix[6:]))
	if hashLength > 20 {
		return true, false
	}
	if _, err := file.Seek(hashLength, io.SeekCurrent); err != nil {
		return false, false
	}
	var header [24]byte
	if !read(header[:]) {
		return info.Size() < 34+hashLength, false
	}
	pieceLength := uint64(order.Uint32(header[:4]))
	total := order.Uint64(header[4:12])
	bitmapLength := uint64(order.Uint32(header[20:]))
	if pieceLength == 0 || total > 1<<63-1 {
		return true, false
	}
	if remote > 0 && total != uint64(remote) {
		return true, false
	}
	pieces := (total + pieceLength - 1) / pieceLength
	if bitmapLength != (pieces+7)/8 {
		return true, false
	}
	position := int64(34+hashLength) + int64(bitmapLength)
	if position+4 > info.Size() {
		return true, false
	}
	if _, err := file.Seek(position, io.SeekStart); err != nil {
		return false, false
	}
	var count [4]byte
	if !read(count[:]) {
		return false, false
	}
	inflight := uint64(order.Uint32(count[:]))
	position += 4
	if inflight > pieces || inflight > uint64((info.Size()-position)/12) {
		return true, false
	}
	if inflight > 4096 {
		return false, false
	}
	for i := uint64(0); i < inflight; i++ {
		var piece [12]byte
		if !read(piece[:]) {
			return false, false
		}
		index := uint64(order.Uint32(piece[:4]))
		length := uint64(order.Uint32(piece[4:8]))
		bitmap := uint64(order.Uint32(piece[8:]))
		if index >= pieces || length == 0 || length > pieceLength || bitmap != ((length+16383)/16384+7)/8 {
			return true, false
		}
		position += 12 + int64(bitmap)
		if position > info.Size() {
			return true, false
		}
		if _, err := file.Seek(position, io.SeekStart); err != nil {
			return false, false
		}
	}
	if hashLength != 0 || total == 0 || position != info.Size() || bitmapLength > 64*1024 {
		return false, false
	}
	// Stable HTTP maps use a high-bit-first piece bitmap. Ignore padding bits.
	var buffer [512]byte
	for start := uint64(0); start < bitmapLength; {
		block := buffer[:min(uint64(len(buffer)), bitmapLength-start)]
		if _, err := file.ReadAt(block, int64(34+start)); err != nil {
			return false, false
		}
		for index, bits := range block {
			valid := min(uint64(8), pieces-(start+uint64(index))*8)
			mask := byte(0xff << (8 - valid))
			if bits&mask != mask {
				return false, true
			}
		}
		start += uint64(len(block))
	}
	return false, false
}
