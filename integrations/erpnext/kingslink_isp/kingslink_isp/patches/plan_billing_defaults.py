"""Preserve the former seven-day default for pre-policy plans, once only."""
import frappe


def execute():
    # Prior app releases always snapshotted 7/0 into new subscriptions. Schema
    # adds Int columns as zero; seed only existing plans at this migration.
    # New native plans receive JSON defaults. Existing subscriptions never change.
    frappe.db.sql("UPDATE `tabISP Plan` SET due_days=7,grace_days=0")
