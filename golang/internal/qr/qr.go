package qr

import (
	"fmt"
	"strings"

	qrcode "github.com/skip2/go-qrcode"
)

// RenderSVG encodes text into a crisp inline SVG QR code matching the Node /api/qr output.
func RenderSVG(text string) (string, error) {
	q, err := qrcode.New(text, qrcode.Medium)
	if err != nil {
		return "", err
	}
	q.DisableBorder = true
	bitmap := q.Bitmap()
	n := len(bitmap)
	const margin = 2
	viewSize := n + margin*2

	var pathBuf strings.Builder
	for y := 0; y < n; y++ {
		for x := 0; x < n; x++ {
			if bitmap[y][x] {
				fmt.Fprintf(&pathBuf, "M%d %dh1v1h-1z", x+margin, y+margin)
			}
		}
	}

	return fmt.Sprintf(
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d %d" width="260" height="260" shape-rendering="crispEdges"><rect width="100%%" height="100%%" fill="#ffffff"/><path fill="#0f172a" d="%s"/></svg>`,
		viewSize,
		viewSize,
		pathBuf.String(),
	), nil
}
