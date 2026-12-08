import { BadRequestException } from '@nestjs/common';

/** Shared request validation helpers. No feature logic belongs here. */

export function textField(value: unknown, label: string, max: number, min = 1): string {
  if (typeof value !== 'string' || value.trim().length < min || value.trim().length > max) {
    throw new BadRequestException(`${label} must contain ${min}–${max} characters`);
  }
  return value.trim();
}

export function uuid(value: unknown, label = 'ID'): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
    throw new BadRequestException(`Invalid ${label}`);
  }
  return value;
}

export function allowedFields(body: unknown, keys: string[]): void {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(k => !keys.includes(k))) {
    throw new BadRequestException('Unexpected request fields');
  }
}
