package httpapi_test

import (
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"shop/internal/apitypes"
	"shop/internal/ocr"
)

// An upload that carries text recognised on the device is parsed without calling the OCR service.
func TestUploadWithDeviceOCR(t *testing.T) {
	e := newEnv(t)
	res := ocr.Result{Engine: "apple-vision", MS: 300, Width: 400, Height: 300, Lines: []ocr.Line{
		{Text: "MELK", Conf: 0.9, Box: [4]float64{10, 40, 200, 65}}, {Text: "1,29", Conf: 0.9, Box: [4]float64{300, 40, 360, 65}},
		{Text: "TOTAAL", Conf: 0.9, Box: [4]float64{10, 80, 200, 105}}, {Text: "1,29", Conf: 0.9, Box: [4]float64{300, 80, 360, 105}},
	}}
	raw, _ := json.Marshal(res)
	rec := e.upload(0, pngBytes(77), map[string]string{"ocr": string(raw)})
	if rec.Code != http.StatusAccepted {
		t.Fatalf("upload: %d %s", rec.Code, rec.Body)
	}
	up := decodeAs[apitypes.Receipt](t, rec)
	e.drain()
	if n := e.ocr.calls.Load(); n != 0 {
		t.Fatalf("OCR service called %d times, want 0", n)
	}
	got := decodeAs[apitypes.Receipt](t, e.do("GET", fmt.Sprintf("/v1/receipts/%d", up.Id), nil))
	if got.TotalCents == nil || *got.TotalCents != 129 {
		t.Fatalf("total = %v, want 129", got.TotalCents)
	}
	var engine string
	if err := e.conn.QueryRow(`SELECT ocr_engine FROM receipts WHERE id = ?`, up.Id).Scan(&engine); err != nil || engine != "device:apple-vision" {
		t.Fatalf("engine = %q, %v", engine, err)
	}
	if rec := e.upload(0, pngBytes(78), map[string]string{"ocr": `{"lines":[]}`}); rec.Code != http.StatusBadRequest {
		t.Fatalf("empty ocr: %d, want 400", rec.Code)
	}
	if rec := e.upload(0, pngBytes(79), map[string]string{"ocr": `nope`}); rec.Code != http.StatusBadRequest {
		t.Fatalf("bad ocr json: %d, want 400", rec.Code)
	}
}
