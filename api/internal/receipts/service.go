// Package receipts owns the receipt lifecycle: ingest, OCR, parse,
// persist, review edits, and re-processing.
package receipts

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"

	"shop/internal/jobs"
	"shop/internal/match"
	"shop/internal/ocr"
	"shop/internal/receipt"
	"shop/internal/shopsuggest"
	"shop/internal/store"
	"shop/internal/store/db"
	"shop/internal/telemetry"
	"shop/internal/translate"
)

const JobProcess = "process_receipt"

var (
	ErrNotFound      = errors.New("not found")
	ErrUnsupported   = errors.New("unsupported image type; use JPEG or PNG")
	ErrEdited        = errors.New("receipt was confirmed or edited; use force to discard edits")
	ErrInvalid       = errors.New("invalid input")
	errNoOCR         = errors.New("no stored OCR output")
	ErrHEIC          = fmt.Errorf("%w: HEIC/HEIF is not accepted; convert the photo to JPEG before uploading", ErrUnsupported)
	allowedImageType = map[string]string{"image/jpeg": ".jpg", "image/png": ".png"}
)

// DuplicateError is returned when the same image was uploaded before.
type DuplicateError struct{ ID int64 }

func (e DuplicateError) Error() string { return fmt.Sprintf("duplicate of receipt %d", e.ID) }

type Service struct {
	conn      *sql.DB
	q         *db.Queries
	ocr       *ocr.Client
	fallback  *ocr.Client
	queue     *jobs.Queue
	imagesDir string
	loc       *time.Location
	log       *slog.Logger
	matcher   *match.Matcher      // scan-time product matching, on this household's database
	gloss     *translate.Glossary // the household's taught words; nil = built-in glossary only
}

type Config struct {
	ImagesDir string
	Location  *time.Location
}

func New(conn *sql.DB, ocrClient, fallback *ocr.Client, queue *jobs.Queue, cfg Config, log *slog.Logger) *Service {
	s := &Service{
		conn: conn, q: db.New(conn), ocr: ocrClient, fallback: fallback, queue: queue,
		imagesDir: cfg.ImagesDir, loc: cfg.Location, log: log, matcher: match.NewMatcher(conn),
	}
	queue.Register(JobProcess, jobs.Handler{Run: s.runJob, OnFail: s.onJobFail})
	return s
}

type processPayload struct {
	ReceiptID int64 `json:"receipt_id"`
	OCR       bool  `json:"ocr"` // run OCR first (otherwise parse stored output)
}

// Ingest stores the image, creates a pending receipt and queues processing.
// shopID may be nil: the receipt is then unassigned until a shop is chosen or suggested.
// photoTakenAt is only a hint stored for the date fix; it never becomes purchased_at here.
func (s *Service) Ingest(ctx context.Context, shopID *int64, purchasedAt, photoTakenAt *time.Time, image []byte) (db.Receipt, error) {
	return s.IngestWithOCR(ctx, shopID, purchasedAt, photoTakenAt, image, nil)
}

// maxClientOCRLines bounds text recognised on the phone: a receipt has a few hundred lines at most.
const maxClientOCRLines = 3000

// IngestWithOCR is Ingest for a client that already recognised the text on the device (an opt-in, experimental
// path). The text is stored as the receipt's OCR output and only parsed here; the OCR service is not called.
// A nil clientOCR is the normal path.
func (s *Service) IngestWithOCR(ctx context.Context, shopID *int64, purchasedAt, photoTakenAt *time.Time, image []byte, clientOCR *ocr.Result) (db.Receipt, error) {
	var clientJSON []byte
	if clientOCR != nil {
		if len(clientOCR.Lines) == 0 || len(clientOCR.Lines) > maxClientOCRLines {
			return db.Receipt{}, fmt.Errorf("%w: ocr must have 1 to %d lines", ErrInvalid, maxClientOCRLines)
		}
		var err error
		if clientJSON, err = json.Marshal(clientOCR); err != nil {
			return db.Receipt{}, fmt.Errorf("%w: ocr: %v", ErrInvalid, err)
		}
	}
	ext, ok := allowedImageType[http.DetectContentType(image)]
	if !ok {
		if isHEIF(image) {
			return db.Receipt{}, ErrHEIC
		}
		return db.Receipt{}, ErrUnsupported
	}
	if shopID != nil {
		if _, err := s.q.GetShop(ctx, *shopID); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return db.Receipt{}, fmt.Errorf("%w: shop %d does not exist", ErrInvalid, *shopID)
			}
			return db.Receipt{}, err
		}
	}

	sum := sha256.Sum256(image)
	sha := hex.EncodeToString(sum[:])
	if existing, err := s.q.GetReceiptBySHA(ctx, sha); err == nil {
		return existing, DuplicateError{ID: existing.ID}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return db.Receipt{}, err
	}

	rel := filepath.Join("receipts", sha[:2], sha+ext)
	if err := writeFileAtomic(filepath.Join(s.imagesDir, rel), image); err != nil {
		return db.Receipt{}, err
	}

	var rec db.Receipt
	err := store.InTx(ctx, s.conn, func(q *db.Queries) error {
		now := store.Now()
		var err error
		rec, err = q.CreateReceipt(ctx, db.CreateReceiptParams{
			ShopID: store.NullInt(shopID), PurchasedAt: store.NullTS(purchasedAt), PhotoTakenAt: store.NullTS(photoTakenAt), DateLocked: boolInt(purchasedAt != nil), ImagePath: rel,
			ImageSha256: sha, CreatedAt: now, UpdatedAt: now,
		})
		if err != nil {
			return err
		}
		if clientJSON != nil {
			if err := q.SetReceiptOCR(ctx, db.SetReceiptOCRParams{
				OcrEngine: sql.NullString{String: clientOCR.Engine, Valid: true}, OcrMs: sql.NullInt64{Int64: int64(clientOCR.MS), Valid: true},
				RawOcrJson: sql.NullString{String: string(clientJSON), Valid: true}, UpdatedAt: now, ID: rec.ID,
			}); err != nil {
				return err
			}
		}
		return jobs.Enqueue(ctx, q, JobProcess, processPayload{ReceiptID: rec.ID, OCR: clientJSON == nil})
	})
	if err != nil {
		return db.Receipt{}, err
	}
	s.queue.Notify()
	return rec, nil
}

// Requeue schedules a re-parse (ocr=false) or re-OCR (ocr=true).
func (s *Service) Requeue(ctx context.Context, id int64, withOCR, force bool) (db.Receipt, error) {
	rec, err := s.get(ctx, id)
	if err != nil {
		return rec, err
	}
	if !force {
		edited, err := s.isEdited(ctx, rec)
		if err != nil {
			return rec, err
		}
		if edited {
			return rec, ErrEdited
		}
	}
	if !withOCR && !rec.RawOcrJson.Valid {
		withOCR = true
	}
	err = store.InTx(ctx, s.conn, func(q *db.Queries) error {
		if force {
			if err := q.ClearHeaderEdited(ctx, db.ClearHeaderEditedParams{UpdatedAt: store.Now(), ID: id}); err != nil {
				return err
			}
		}
		if err := q.SetReceiptStatus(ctx, db.SetReceiptStatusParams{Status: "pending", UpdatedAt: store.Now(), ID: id}); err != nil {
			return err
		}
		return jobs.Enqueue(ctx, q, JobProcess, processPayload{ReceiptID: id, OCR: withOCR})
	})
	if err != nil {
		return rec, err
	}
	s.queue.Notify()
	return s.get(ctx, id)
}

func (s *Service) isEdited(ctx context.Context, rec db.Receipt) (bool, error) {
	if rec.ConfirmedAt.Valid || rec.HeaderEdited != 0 {
		return true, nil
	}
	lines, err := s.q.ListLines(ctx, rec.ID)
	if err != nil {
		return false, err
	}
	for _, l := range lines {
		if l.UserEdited != 0 {
			return true, nil
		}
	}
	return false, nil
}

func (s *Service) runJob(ctx context.Context, payload []byte) error {
	var p processPayload
	if err := json.Unmarshal(payload, &p); err != nil {
		return jobs.Permanent(err)
	}
	return s.Process(ctx, p.ReceiptID, p.OCR)
}

func (s *Service) onJobFail(ctx context.Context, payload []byte, err error) {
	var p processPayload
	if json.Unmarshal(payload, &p) != nil {
		return
	}
	_ = s.q.SetReceiptStatus(ctx, db.SetReceiptStatusParams{Status: "failed", UpdatedAt: store.Now(), ID: p.ReceiptID})
	telemetry.ReceiptProcessed("failed")
}

// Process runs OCR (optionally) and the parser for one receipt, then
// replaces its lines.
func (s *Service) Process(ctx context.Context, id int64, withOCR bool) (err error) {
	ctx, span := telemetry.Start(ctx, "receipt.process")
	defer func() { span.End(err) }()
	rec, err := s.q.GetReceipt(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return jobs.Permanent(fmt.Errorf("receipt %d: %w", id, ErrNotFound))
	}
	if err != nil {
		return err
	}
	if err := s.q.SetReceiptStatus(ctx, db.SetReceiptStatusParams{Status: "processing", UpdatedAt: store.Now(), ID: id}); err != nil {
		return err
	}

	var res ocr.Result
	if withOCR || !rec.RawOcrJson.Valid {
		if res, err = s.recognize(ctx, s.ocr, rec); err != nil {
			return err
		}
	} else if err := json.Unmarshal([]byte(rec.RawOcrJson.String), &res); err != nil {
		return jobs.Permanent(fmt.Errorf("%w: %v", errNoOCR, err))
	}

	parsed := s.parse(ctx, res)

	// One retry with the fallback engine when the primary result needs review.
	if withOCR && s.fallback != nil && len(parsed.Reasons) > 0 {
		if alt, err := s.recognize(ctx, s.fallback, rec); err != nil {
			s.log.Warn("fallback ocr failed", "receipt", id, "err", err)
		} else if p2 := s.parse(ctx, alt); len(p2.Reasons) < len(parsed.Reasons) {
			res, parsed = alt, p2
		}
	}
	return s.persist(ctx, rec, res, parsed)
}

func (s *Service) recognize(ctx context.Context, c *ocr.Client, rec db.Receipt) (ocr.Result, error) {
	img, err := os.ReadFile(filepath.Join(s.imagesDir, rec.ImagePath))
	if err != nil {
		return ocr.Result{}, jobs.Permanent(err)
	}
	peer := "ocr"
	if c == s.fallback && c != s.ocr {
		peer = "ocr_fallback"
	}
	ctx, span := telemetry.Start(ctx, "receipt.ocr", telemetry.Peer(peer))
	start := time.Now()
	res, err := c.Recognize(ctx, filepath.Base(rec.ImagePath), bytes.NewReader(img))
	telemetry.OCRDone(peer, time.Since(start), err)
	if err == nil {
		span.Set(attribute.String(telemetry.KeyOCREngine, telemetry.Label(strings.ToLower(res.Engine))))
	}
	span.End(err)
	return res, err
}

// parse runs the receipt parser inside its own span.
func (s *Service) parse(ctx context.Context, res ocr.Result) receipt.Result {
	_, span := telemetry.Start(ctx, "receipt.parse")
	defer span.End(nil)
	return receipt.Parse(res, receipt.Options{Location: s.loc, Now: time.Now()})
}

func (s *Service) persist(ctx context.Context, rec db.Receipt, res ocr.Result, parsed receipt.Result) error {
	raw, err := json.Marshal(res)
	if err != nil {
		return err
	}
	status := "ok"
	if len(parsed.Reasons) > 0 {
		status = "needs_review"
	}
	reasons, _ := json.Marshal(parsed.Reasons)

	// Product matching reads only: done before the write transaction opens. A matcher failure never fails
	// the receipt; its lines just stay unlinked and unsuggested (the app falls back to live suggestions).
	_, mspan := telemetry.Start(ctx, "receipt.match")
	matches, err := s.matchLines(ctx, rec, parsed.Lines)
	mspan.End(err)
	if err != nil {
		s.log.Warn("scan matching", "receipt", rec.ID, "err", err)
		matches = make([]lineMatch, len(parsed.Lines))
	}

	ctx, pspan := telemetry.Start(ctx, "receipt.persist")
	err = store.InTx(ctx, s.conn, func(q *db.Queries) error {
		now := store.Now()
		if err := q.SetReceiptOCR(ctx, db.SetReceiptOCRParams{
			OcrEngine: store.Str(res.Engine), OcrMs: sql.NullInt64{Int64: res.MS, Valid: true},
			RawOcrJson: store.Str(string(raw)), UpdatedAt: now, ID: rec.ID,
		}); err != nil {
			return err
		}
		if err := shopsuggest.StoreHeader(ctx, q, rec.ID, string(raw)); err != nil {
			return err
		}
		kept, err := collectUserLinks(ctx, q, rec.ID)
		if err != nil {
			return err
		}
		if err := q.DeleteLinesForReceipt(ctx, rec.ID); err != nil {
			return err
		}
		ids := make([]int64, len(parsed.Lines))
		for i, l := range parsed.Lines {
			norm := match.Normalise(l.RawText)
			var parent sql.NullInt64
			if l.Parent >= 0 && l.Parent < i {
				parent = sql.NullInt64{Int64: ids[l.Parent], Valid: true}
			}
			arg := db.InsertLineParams{
				ReceiptID: rec.ID, LineNo: int64(i + 1), RawText: l.RawText, NormText: norm,
				Kind: string(l.Kind), Qty: l.Qty, Unit: l.Unit, UnitPriceCents: store.NullInt(l.UnitPriceCents),
				LineTotalCents: l.LineTotalCents, VatCode: store.Str(l.VATCode), ParentLineID: parent,
			}
			var keptProduct int64
			if l.Kind == receipt.KindItem && norm != "" {
				keptProduct, _ = takeUserLink(kept, norm, l.LineTotalCents)
			}
			lineParams(&arg, matches[i], keptProduct)
			row, err := q.InsertLine(ctx, arg)
			if err != nil {
				return err
			}
			ids[i] = row.ID
		}
		return q.SetReceiptParsed(ctx, db.SetReceiptParsedParams{
			PurchasedAt:    store.NullTS(parsed.PurchasedAt), // ignored when date_locked
			TotalCents:     store.NullInt(parsed.TotalCents),
			ParsedSumCents: sql.NullInt64{Int64: parsed.SumCents, Valid: true},
			PaymentMethod:  store.Str(parsed.PaymentMethod),
			Status:         status,
			ReviewReasons:  store.Str(string(reasons)),
			ParserVersion:  sql.NullInt64{Int64: receipt.ParserVersion, Valid: true},
			UpdatedAt:      now,
			ID:             rec.ID,
		})
	})
	pspan.Set(telemetry.Outcome(status))
	pspan.End(err)
	if err == nil {
		telemetry.ReceiptProcessed(status)
	}
	return err
}

func (s *Service) get(ctx context.Context, id int64) (db.Receipt, error) {
	rec, err := s.q.GetReceipt(ctx, id)
	if errors.Is(err, sql.ErrNoRows) {
		return rec, ErrNotFound
	}
	return rec, err
}

// Delete removes the receipt, its lines, and its image file.
func (s *Service) Delete(ctx context.Context, id int64) error {
	rec, err := s.get(ctx, id)
	if err != nil {
		return err
	}
	if _, err := s.q.DeleteReceipt(ctx, id); err != nil {
		return err
	}
	if err := os.Remove(filepath.Join(s.imagesDir, rec.ImagePath)); err != nil && !errors.Is(err, os.ErrNotExist) {
		s.log.Warn("remove receipt image", "path", rec.ImagePath, "err", err)
	}
	return nil
}

// ImagePath returns the absolute path of the receipt image.
func (s *Service) ImagePath(rec db.Receipt) string {
	return filepath.Join(s.imagesDir, rec.ImagePath)
}

func writeFileAtomic(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	if _, err := os.Stat(path); err == nil {
		return nil // content-addressed: already there
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".upload-*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

// isHEIF reports an ISO-BMFF "ftyp" box with a HEIC/HEIF brand (iPhone photos).
func isHEIF(b []byte) bool {
	if len(b) < 12 || string(b[4:8]) != "ftyp" {
		return false
	}
	switch string(b[8:12]) {
	case "heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1":
		return true
	}
	return false
}
