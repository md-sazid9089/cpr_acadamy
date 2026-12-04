import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import Modal from '@/components/ui/Modal.jsx';
import Input from '@/components/ui/Input.jsx';
import Button from '@/components/ui/Button.jsx';
import FormError from '@/components/ui/FormError.jsx';
import { applyServerErrors } from '@/lib/form-errors';

function isFacebookUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && (url.hostname === 'facebook.com' || url.hostname.endsWith('.facebook.com'))
      && !url.port
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
}

/**
 * Build the validation schema from the section's field list. Required fields
 * must be non-empty; optional ones may be blank. Email and Facebook URL get format checks.
 */
function buildSchema(fields) {
  return z.object(
    Object.fromEntries(
      fields.map((field) => {
        if (field.key === 'email') {
          return [
            field.key,
            z
              .string()
              .trim()
              .min(1, 'Email is required.')
              .email('Enter a valid email address.'),
          ];
        }
        if (field.key === 'facebookId') {
          const facebookUrl = z
            .string()
            .trim()
            .url('Enter a valid Facebook URL.')
            .max(300)
            .refine(isFacebookUrl, 'Enter an HTTPS Facebook URL, such as https://www.facebook.com/');
          return [field.key, field.optional ? z.union([z.literal(''), facebookUrl]) : facebookUrl];
        }
        const base = z.string().trim();
        return [
          field.key,
          field.optional ? base : base.min(1, `${field.label} is required.`),
        ];
      }),
    ),
  );
}

/**
 * Edit dialog for one profile section. The form is generated from the same
 * field metadata that renders the read-only view.
 *
 * @param {Object} props
 * @param {boolean} props.open
 * @param {() => void} props.onClose
 * @param {{ id: string, title: string, fields: object[] }} props.section
 * @param {Record<string, string>} props.values
 * @param {(payload: { section: string, values: object }) => Promise<any>} props.onSave
 * @param {boolean} [props.isSaving]
 */
export default function EditSectionModal({ open, onClose, section, values, onSave, isSaving }) {
  const [formError, setFormError] = useState(null);
  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm({
    resolver: zodResolver(buildSchema(section.fields)),
    // Empty strings rather than undefined keep every input controlled.
    defaultValues: Object.fromEntries(
      section.fields.map((field) => [field.key, values?.[field.key] ?? '']),
    ),
  });

  const submit = handleSubmit(async (formValues) => {
    setFormError(null);
    try {
      await onSave({ section: section.id, values: formValues });
    } catch (error) {
      // The API names these fields 'values.<key>'; show each message under its own field.
      const fieldErrors = Object.fromEntries(Object.entries(error.fieldErrors ?? {}).map(([path, message]) => [path.replace(/^values\./, ''), message]));
      setFormError(applyServerErrors({ ...error, fieldErrors }, setError, section.fields.map((field) => field.key)));
      return;
    }
    onClose();
  });

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={`Edit ${section.title}`}
      description="Changes are saved to your account immediately."
      footer={
        <>
          <Button variant="outline" onClick={onClose} disabled={isSaving}>
            Cancel
          </Button>
          <Button onClick={submit} isLoading={isSaving}>
            Save changes
          </Button>
        </>
      }
    >
      <form onSubmit={submit} className="grid gap-4 sm:grid-cols-2" noValidate>
        {formError && <FormError className="sm:col-span-2">{formError}</FormError>}
        {section.fields.map((field) => {
          const error = errors[field.key]?.message;
          const spanFull = field.type === 'textarea';

          if (field.type === 'select') {
            return (
              <div key={field.key} className="space-y-1.5">
                <label
                  htmlFor={`edit-${field.key}`}
                  className="block text-sm font-medium text-stone-700 dark:text-brand-200"
                >
                  {field.label}
                  {!field.optional && <span aria-hidden="true" className="ml-0.5 text-red-500">*</span>}
                </label>
                <select
                  id={`edit-${field.key}`}
                  {...register(field.key)}
                  required={!field.optional}
                  aria-invalid={error ? 'true' : undefined}
                  aria-describedby={error ? `edit-${field.key}-error` : undefined}
                  className={`block w-full rounded-lg border bg-white px-3 py-2.5 text-sm text-stone-900 transition-colors focus:border-stone-200 dark:bg-surface-dark-subtle dark:text-brand-200 ${
                    error
                      ? 'border-red-500 dark:border-red-400'
                      : 'border-stone-200 dark:border-stone-200'
                  }`}
                >
                  <option value="">Select…</option>
                  {field.options.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
                {error && <p id={`edit-${field.key}-error`} className="text-sm text-red-600 dark:text-red-400">{error}</p>}
              </div>
            );
          }

          if (field.type === 'textarea') {
            return (
              <div key={field.key} className="space-y-1.5 sm:col-span-2">
                <label
                  htmlFor={`edit-${field.key}`}
                  className="block text-sm font-medium text-stone-700 dark:text-brand-200"
                >
                  {field.label}
                  {!field.optional && <span aria-hidden="true" className="ml-0.5 text-red-500">*</span>}
                </label>
                <textarea
                  id={`edit-${field.key}`}
                  rows={3}
                  {...register(field.key)}
                  required={!field.optional}
                  aria-invalid={error ? 'true' : undefined}
                  aria-describedby={error ? `edit-${field.key}-error` : undefined}
                  className={`block w-full rounded-lg border bg-white px-3 py-2.5 text-sm text-stone-900 transition-colors focus:border-stone-200 dark:bg-surface-dark-subtle dark:text-brand-200 ${
                    error
                      ? 'border-red-500 dark:border-red-400'
                      : 'border-stone-200 dark:border-stone-200'
                  }`}
                />
                {error && <p id={`edit-${field.key}-error`} className="text-sm text-red-600 dark:text-red-400">{error}</p>}
              </div>
            );
          }

          return (
            <Input
              key={field.key}
              id={`edit-${field.key}`}
              label={field.label}
              type={field.key === 'facebookId' ? 'url' : field.type === 'date' ? 'date' : 'text'}
              placeholder={field.key === 'facebookId' ? 'https://www.facebook.com/' : undefined}
              maxLength={field.key === 'facebookId' ? 300 : undefined}
              required={!field.optional}
              error={error}
              containerClassName={spanFull ? 'sm:col-span-2' : undefined}
              {...register(field.key)}
            />
          );
        })}
      </form>
    </Modal>
  );
}
