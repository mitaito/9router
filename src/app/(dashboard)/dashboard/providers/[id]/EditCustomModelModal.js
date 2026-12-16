"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { Button, Modal, Toggle } from "@/shared/components";
import { CAPACITY_META } from "@/shared/constants/models";

const capKeys = Object.keys(CAPACITY_META);

// Saved values may arrive as caps (what the API stores) or flattened into the
// row itself (contextWindow/maxOutput), so read both spellings.
const seedCaps = (model) => {
  const caps = { ...(model?.caps || {}), ...(model?.limits || {}) };
  return Object.fromEntries(capKeys.map((key) => [key, caps[key] === true]));
};
const seedLimit = (model, key) => {
  const value = model?.caps?.[key] ?? model?.limits?.[key];
  return Number.isFinite(Number(value)) && value !== "" && value != null ? String(value) : "";
};

function EditCustomModelForm({ model, onSave, onClose }) {
  const [modelId] = useState(model.id || "");
  const [caps, setCaps] = useState(() => seedCaps(model));
  const [contextWindow, setContextWindow] = useState(() => seedLimit(model, "contextWindow"));
  const [maxOutput, setMaxOutput] = useState(() => seedLimit(model, "maxOutput"));
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    if (!modelId || saving) return;
    setSaving(true);
    try {
      await onSave(modelId, {
        ...caps,
        ...(contextWindow ? { contextWindow: Number(contextWindow) } : {}),
        ...(maxOutput ? { maxOutput: Number(maxOutput) } : {}),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal isOpen onClose={onClose} title="Edit Model">
      <div className="flex flex-col gap-4">
        <div>
          <label className="text-sm font-medium mb-1.5 block">Model ID</label>
          <code className="block w-full px-3 py-2 text-sm border border-border rounded-lg bg-sidebar font-mono break-all">
            {modelId}
          </code>
          <p className="text-xs text-text-muted mt-1">
            The model ID is the stored key and can&apos;t be changed. Remove and re-add it to rename.
          </p>
        </div>

        <div>
          <label className="text-sm font-medium mb-1.5 block">Capabilities</label>
          <div className="flex flex-wrap gap-4">
            {Object.entries(CAPACITY_META).map(([key, meta]) => (
              <Toggle
                key={key}
                checked={!!caps[key]}
                onChange={(v) => setCaps((prev) => ({ ...prev, [key]: v }))}
                label={meta.label}
                description={meta.desc}
                size="sm"
              />
            ))}
          </div>
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="text-sm font-medium mb-1.5 block">Context window</label>
            <input
              type="number"
              min="1"
              step="1"
              value={contextWindow}
              onChange={(e) => setContextWindow(e.target.value)}
              placeholder="Empty = catalog default"
              className="w-full px-3 py-2 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
            />
          </div>
          <div>
            <label className="text-sm font-medium mb-1.5 block">Maximum output</label>
            <input
              type="number"
              min="1"
              step="1"
              value={maxOutput}
              onChange={(e) => setMaxOutput(e.target.value)}
              placeholder="Empty = catalog default"
              className="w-full px-3 py-2 text-sm border border-border rounded-lg bg-background focus:outline-none focus:border-primary"
            />
          </div>
        </div>

        <div className="flex gap-2 pt-1">
          <Button onClick={onClose} variant="ghost" fullWidth size="sm">Cancel</Button>
          <Button onClick={handleSave} fullWidth size="sm" disabled={saving}>
            {saving ? "Saving..." : "Save Changes"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

// Keyed by model id so opening another model remounts the form with fresh
// seeded state instead of syncing state from an effect.
export default function EditCustomModelModal({ isOpen, model, onSave, onClose }) {
  if (!isOpen || !model) return null;
  return (
    <EditCustomModelForm
      key={`${model.providerAlias || ""}-${model.id || ""}`}
      model={model}
      onSave={onSave}
      onClose={onClose}
    />
  );
}

EditCustomModelForm.propTypes = {
  model: PropTypes.shape({
    id: PropTypes.string,
    caps: PropTypes.object,
    limits: PropTypes.object,
  }).isRequired,
  onSave: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
};

EditCustomModelModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  model: PropTypes.shape({
    id: PropTypes.string,
    providerAlias: PropTypes.string,
    caps: PropTypes.object,
    limits: PropTypes.object,
  }),
  onSave: PropTypes.func.isRequired,
  onClose: PropTypes.func.isRequired,
};
