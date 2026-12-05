package main

import (
	"flag"
	"fmt"
	"log"
	"os"

	"openkvm/internal/store"
)

func main() {
	source := flag.String("source", "", "path to an offline OpenKVM bbolt database")
	flag.Parse()
	if *source == "" || flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	if err := store.MigrateBolt(*source, os.Getenv("OPENKVM_DATABASE_URL")); err != nil {
		log.Fatal(err)
	}
	fmt.Println("OpenKVM metadata migration committed.")
}
