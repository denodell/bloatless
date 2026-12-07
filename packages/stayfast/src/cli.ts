#!/usr/bin/env node
import { STAYFAST } from './brand.ts';
import { start } from './main.ts';

start({ brand: STAYFAST, tagline: 'Compare two versions of your app on every measurement you plug in, and check that a change made it better without breaking anything.' });
