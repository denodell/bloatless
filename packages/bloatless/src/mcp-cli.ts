#!/usr/bin/env node
import { serveStdio } from 'harness';
import { runtime } from './preset.ts';

serveStdio(runtime, process.argv[2] ?? process.cwd());
