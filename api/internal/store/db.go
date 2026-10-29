// Package store owns the SQLite connection, migrations and generated queries.
package store

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/pressly/goose/v3"
	_ "modernc.org/sqlite"

	"shop/internal/migrations"
	"shop/internal/telemetry"
)

// Open opens (creating if needed) the SQLite database at path with the
// pragmas every connection needs. Pragmas go in the DSN so they apply to
// each pooled connection, not just the first.
func Open(path string) (*sql.DB, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}
	dsn := "file:" + path +
		"?_pragma=journal_mode(WAL)" +
		"&_pragma=foreign_keys(1)" +
		"&_pragma=busy_timeout(5000)" +
		"&_pragma=synchronous(NORMAL)" +
		"&_pragma=cache_size(-32768)" + // 32 MB page cache per connection
		"&_pragma=temp_store(MEMORY)" +
		"&_pragma=mmap_size(268435456)" +
		"&_txlock=immediate"
	db, err := telemetry.OpenSQL("sqlite", dsn, "household") // plain sql.Open unless telemetry is on
	if err != nil {
		return nil, err
	}
	if err := db.PingContext(context.Background()); err != nil {
		db.Close()
		return nil, fmt.Errorf("open %s: %w", path, err)
	}
	return db, nil
}

// Migrate applies all pending migrations.
func Migrate(ctx context.Context, db *sql.DB) error {
	p, err := newProvider(db)
	if err != nil {
		return err
	}
	_, err = p.Up(ctx)
	dropPooledConns(db)
	return err
}

// dropPooledConns closes idle connections. A migration may edit the stored schema in place
// (00012), which a connection that already parsed the old schema would not notice.
func dropPooledConns(db *sql.DB) {
	db.SetMaxIdleConns(0)
	db.SetMaxIdleConns(2)
}

// MigrateTo applies migrations up to and including version (for tests).
func MigrateTo(ctx context.Context, db *sql.DB, version int64) error {
	p, err := newProvider(db)
	if err != nil {
		return err
	}
	_, err = p.UpTo(ctx, version)
	dropPooledConns(db)
	return err
}

// MigrateDownTo rolls migrations back to version (0 = everything); used by tests.
func MigrateDownTo(ctx context.Context, db *sql.DB, version int64) error {
	p, err := newProvider(db)
	if err != nil {
		return err
	}
	_, err = p.DownTo(ctx, version)
	dropPooledConns(db)
	return err
}

// PendingMigrations reports whether Migrate would change the schema, and
// the current version (0 for a fresh database).
func PendingMigrations(ctx context.Context, db *sql.DB) (bool, int64, error) {
	p, err := newProvider(db)
	if err != nil {
		return false, 0, err
	}
	pending, err := p.HasPending(ctx)
	if err != nil {
		return false, 0, err
	}
	v, err := p.GetDBVersion(ctx)
	return pending, v, err
}

// MigrationVersion reports the current schema version.
func MigrationVersion(ctx context.Context, db *sql.DB) (int64, error) {
	p, err := newProvider(db)
	if err != nil {
		return 0, err
	}
	return p.GetDBVersion(ctx)
}

func newProvider(db *sql.DB) (*goose.Provider, error) {
	return goose.NewProvider(goose.DialectSQLite3, db, migrations.FS)
}

// LatestVersion is the newest schema version the binary knows (the highest embedded migration), the
// version every database reaches once it is migrated.
func LatestVersion() int64 {
	ents, _ := migrations.FS.ReadDir(".")
	var latest int64
	for _, e := range ents {
		name := e.Name()
		if i := strings.IndexByte(name, '_'); i > 0 {
			if n, err := strconv.ParseInt(name[:i], 10, 64); err == nil && n > latest {
				latest = n
			}
		}
	}
	return latest
}
