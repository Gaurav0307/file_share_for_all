package assets

import (
	"embed"
	"io/fs"
)

//go:embed all:public
var embeddedPublic embed.FS

//go:embed vendor/jsQR.js
var JsQR []byte

// PublicFS returns the embedded public web root stripped of the "public" prefix.
func PublicFS() fs.FS {
	sub, err := fs.Sub(embeddedPublic, "public")
	if err != nil {
		panic(err)
	}
	return sub
}
