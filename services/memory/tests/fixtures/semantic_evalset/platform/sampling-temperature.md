# Agent Sampling Temperature

| Field | Value |
| --- | --- |
| Document ID | FEATURE-COLDCHAIN |
| Target version | 1.0 |

## 1. Objective

A dispatched agent's sampling temperature is set by the platform, not by the agent, so two runs of one task behave alike.

## 2. Requirements

### REQ-01 — Default temperature

Every dispatched agent runs with a sampling temperature of 0.2 unless its role declares another value.

### REQ-02 — Declared values

A role may declare a sampling temperature between 0 and 1. A value outside that range is refused when the role is loaded.
