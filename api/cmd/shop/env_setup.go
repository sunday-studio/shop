package main

// Setup that a managed deployment does through environment variables instead of commands.

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"strings"

	"shop/internal/auth"
	"shop/internal/config"
	"shop/internal/store"
	"shop/internal/store/db"
)

// pairingFromEnv makes SHOP_PAIRING_PASSWORD the pairing password. Unset or empty leaves the stored one
// alone. Phones already paired stay paired when it changes. The password is never logged.
func pairingFromEnv(ctx context.Context, conn *sql.DB) error {
	pw := os.Getenv("SHOP_PAIRING_PASSWORD")
	if pw == "" {
		return nil
	}
	q := db.New(conn)
	err := auth.CheckPassword(ctx, q, pw)
	if errors.Is(err, auth.ErrNoPassword) || errors.Is(err, auth.ErrWrongPassword) {
		err = auth.SetPassword(ctx, q, pw)
	}
	if err != nil {
		return fmt.Errorf("SHOP_PAIRING_PASSWORD: %w", err)
	}
	return nil
}

// scheduleBackupsInServer runs the nightly backup inside the server when SHOP_BACKUP_SCHEDULE=on, so a
// deployment needs no second container. It creates the backup folder and returns at once.
func scheduleBackupsInServer(ctx context.Context, log *slog.Logger, cfg config.Config) error {
	if !strings.EqualFold(os.Getenv("SHOP_BACKUP_SCHEDULE"), "on") {
		return nil
	}
	hh, mm, err := parseClock(cfg.BackupAt)
	if err != nil {
		return fmt.Errorf("BACKUP_AT: %w", err)
	}
	if err := os.MkdirAll(cfg.BackupDir, 0o755); err != nil {
		return fmt.Errorf("BACKUP_DIR: %w", err)
	}
	conn, err := store.Open(cfg.DBPath()) // its own connection, as the backup command has
	if err != nil {
		return err
	}
	go func() {
		defer conn.Close()
		runBackupSchedule(ctx, log, cfg, conn, cfg.BackupDir, cfg.BackupKeepDays, hh, mm)
	}()
	return nil
}
