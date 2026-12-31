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
	countOnly := flag.Bool("count-resources", false, "print managed resource count in the offline bbolt database and exit")
	flag.Parse()
	if *source == "" || flag.NArg() != 0 {
		flag.Usage()
		os.Exit(2)
	}
	if *countOnly {
		n, err := store.CountBoltResources(*source)
		if err != nil {
			log.Fatal(err)
		}
		fmt.Println(n)
		return
	}
	if err := store.MigrateBolt(*source, os.Getenv("OPENKVM_DATABASE_URL")); err != nil {
		log.Fatal(err)
	}
	fmt.Println("OpenKVM metadata migration committed.")
}
