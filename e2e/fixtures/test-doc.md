# Test Document

## Overview

This is a test document for end-to-end testing. It contains multiple paragraphs with enough text to select and comment on.

## Section One

The authentication system supports email and password login. Users must provide valid credentials to access the application. The system validates all inputs before processing.

## Section Two

Rate limiting prevents <!-- @comment{"id":"da4aa56c-9638-49aa-9ca6-f1a2b1596c47","anchor":"brute force attacks","text":"Written while an agent left a comment","author":"User","timestamp":"2026-12-12T01:20:31.350Z","contextBefore":"ing.\nSection Two\nRate limiting prevents ","contextAfter":". Failed login attempts are tracked per "} -->brute force attacks. Failed login attempts are tracked per IP address. After five failures the account is temporarily locked.

## Section Three

<!-- @comment{"id":"agent-1","anchor":"All passwords","text":"Which cost factor?","author":"Agent"} -->All passwords are hashed with bcrypt. Session tokens are stored in HTTP-only cookies. CSRF protection uses the double-submit cookie pattern.
