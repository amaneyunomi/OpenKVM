package domain

import "errors"

var ErrNotFound = errors.New("resource not found")

type InvalidInput string

func (e InvalidInput) Error() string { return string(e) }

type Conflict string

func (e Conflict) Error() string { return string(e) }
