package main

import (
	"context"
	"path/filepath"
	"testing"

	"shop/internal/auth"
	"shop/internal/store"
	"shop/internal/store/db"
)

func TestPairingPasswordFromEnv(t *testing.T) {
	ctx := context.Background()
	conn, err := store.Open(filepath.Join(t.TempDir(), "shop.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := store.Migrate(ctx, conn); err != nil {
		t.Fatal(err)
	}
	q := db.New(conn)

	for _, pw := range []string{"first-password-1", "second-password-2"} {
		t.Setenv("SHOP_PAIRING_PASSWORD", pw)
		if err := pairingFromEnv(ctx, conn); err != nil {
			t.Fatal(err)
		}
		if err := auth.CheckPassword(ctx, q, pw); err != nil {
			t.Fatalf("%q should pair: %v", pw, err)
		}
	}
	t.Setenv("SHOP_PAIRING_PASSWORD", "")
	if err := pairingFromEnv(ctx, conn); err != nil {
		t.Fatal(err)
	}
	if err := auth.CheckPassword(ctx, q, "second-password-2"); err != nil {
		t.Fatalf("unset must leave the password alone: %v", err)
	}
	t.Setenv("SHOP_PAIRING_PASSWORD", "short")
	if err := pairingFromEnv(ctx, conn); err == nil {
		t.Fatal("a short password must be refused")
	}
}
