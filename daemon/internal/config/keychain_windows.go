//go:build windows

package config

import (
	"encoding/json"
	"fmt"
	"syscall"
	"unsafe"
)

var (
	advapi32    = syscall.NewLazyDLL("advapi32.dll")
	procCredW   = advapi32.NewProc("CredWriteW")
	procCredR   = advapi32.NewProc("CredReadW")
	procCredDel = advapi32.NewProc("CredDeleteW")
	procCredFre = advapi32.NewProc("CredFree")
)

const (
	credTypeGeneric          = 1
	credPersistLocalMachine  = 2
	errElementNotFound       = syscall.Errno(1168)
)

type winCredential struct {
	Flags              uint32
	Type               uint32
	TargetName         *uint16
	Comment            *uint16
	LastWritten        syscall.Filetime
	CredentialBlobSize uint32
	CredentialBlob     *byte
	Persist            uint32
	AttributeCount     uint32
	Attributes         uintptr
	TargetAlias        *uint16
	UserName           *uint16
}

type windowsKeychainStore struct {
	service string
}

func newOSKeychainStore(service string) CredentialStore {
	return &windowsKeychainStore{service: service}
}

func (w *windowsKeychainStore) BackendName() string {
	return "windows-credential-manager"
}

func (w *windowsKeychainStore) targetName(account string) string {
	return w.service + ":" + account
}

func (w *windowsKeychainStore) Save(account string, creds *Credentials) error {
	blob, err := json.Marshal(creds)
	if err != nil {
		return err
	}
	targetPtr, err := syscall.UTF16PtrFromString(w.targetName(account))
	if err != nil {
		return err
	}
	userPtr, err := syscall.UTF16PtrFromString(account)
	if err != nil {
		return err
	}
	var blobPtr *byte
	if len(blob) > 0 {
		blobPtr = &blob[0]
	}
	c := winCredential{
		Type:               credTypeGeneric,
		TargetName:         targetPtr,
		CredentialBlobSize: uint32(len(blob)),
		CredentialBlob:     blobPtr,
		Persist:            credPersistLocalMachine,
		UserName:           userPtr,
	}
	r1, _, callErr := procCredW.Call(uintptr(unsafe.Pointer(&c)), 0)
	if r1 == 0 {
		return fmt.Errorf("wincred CredWriteW failed: %w", callErr)
	}
	return nil
}

func (w *windowsKeychainStore) Load(account string) (*Credentials, error) {
	targetPtr, err := syscall.UTF16PtrFromString(w.targetName(account))
	if err != nil {
		return nil, err
	}
	var credPtr *winCredential
	r1, _, callErr := procCredR.Call(
		uintptr(unsafe.Pointer(targetPtr)),
		uintptr(credTypeGeneric),
		0,
		uintptr(unsafe.Pointer(&credPtr)),
	)
	if r1 == 0 {
		if callErr == errElementNotFound {
			return nil, ErrCredentialsNotFound
		}
		return nil, fmt.Errorf("wincred CredReadW failed: %w", callErr)
	}
	defer procCredFre.Call(uintptr(unsafe.Pointer(credPtr)))

	if credPtr == nil || credPtr.CredentialBlobSize == 0 || credPtr.CredentialBlob == nil {
		return nil, ErrCredentialsNotFound
	}
	blob := unsafe.Slice(credPtr.CredentialBlob, credPtr.CredentialBlobSize)
	var creds Credentials
	if err := json.Unmarshal(blob, &creds); err != nil {
		return nil, fmt.Errorf("wincred unmarshal: %w", err)
	}
	return &creds, nil
}

func (w *windowsKeychainStore) Delete(account string) error {
	targetPtr, err := syscall.UTF16PtrFromString(w.targetName(account))
	if err != nil {
		return err
	}
	r1, _, callErr := procCredDel.Call(
		uintptr(unsafe.Pointer(targetPtr)),
		uintptr(credTypeGeneric),
		0,
	)
	if r1 == 0 {
		if callErr == errElementNotFound {
			return ErrCredentialsNotFound
		}
		return fmt.Errorf("wincred CredDeleteW failed: %w", callErr)
	}
	return nil
}
