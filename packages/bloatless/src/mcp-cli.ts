#!/usr/bin/env node
import { serveStdio } from 'stayfast';
import { runtime } from './preset.ts';

serveStdio(runtime, process.argv[2] ?? process.cwd());
