/** Picks an existing record (visitor, worker, vehicle, delivery...) by typing part of its name or reference. */
import React, { useState } from 'react';
import { colors } from '@vms/ui/tokens';
import { Field } from '../service/shared.js';
import { SuggestInput } from './SuggestInput.js';

/** Document link targets → lookup kinds. */
export const ENTITY_LOOKUP: Record<string, string> = {
  PERSON: 'persons',
  VISITOR_TRANSACTION: 'visits',
  CONTRACTOR_COMPANY: 'companies',
  CONTRACTOR_WORKER: 'workers',
  VEHICLE: 'vehicle-records',
  MATERIAL_ENTRY: 'material-entries',
  CUSTOMER_ACCOUNT: 'customers',
  CUSTOMER_VISIT: 'customer-visits',
  SERVICE_REQUEST: 'service-requests',
};

export const EntityPicker: React.FC<{
  entityType: string;
  value: { id: string; label: string } | null;
  onChange: (v: { id: string; label: string } | null) => void;
  label?: string;
}> = ({ entityType, value, onChange, label = 'Find it' }) => {
  const [text, setText] = useState(value?.label ?? '');
  const kind = ENTITY_LOOKUP[entityType];
  if (!kind) return null;
  return (
    <Field label={label}>
      <SuggestInput
        key={entityType}
        source={kind}
        value={text}
        placeholder="Type a name or reference, then choose from the list"
        onChange={(v, picked) => {
          setText(v);
          // A record must be chosen from the list: typing alone does not link anything.
          onChange(picked?.id ? { id: picked.id, label: picked.label } : null);
        }}
      />
      {text && !value && <span style={{ fontSize: 12, color: colors.status.warning.fg }}>Choose one from the list.</span>}
    </Field>
  );
};
