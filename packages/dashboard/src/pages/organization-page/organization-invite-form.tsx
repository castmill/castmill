import { createSignal } from 'solid-js';
import { OrganizationRole } from '../../types/organization-role.type';
import { Button, Dropdown, FormItem } from '@castmill/ui-common';
import { useI18n } from '../../i18n';
import { store } from '../../store/store';
import { addonRoleItems } from '../../utils/addon-access';
import { MEMBERSHIP_DURATIONS } from '../../utils/membership-duration';

import style from './organization-invite-form.module.scss';

// The server only checks that an email is present; this catches obvious typos.
const EMAIL_PATTERN = /^[^\s@]+@[^.\s@]+(?:\.[^.\s@]+)+$/;

export const OrganizationInviteForm = (props: {
  organizationId: string;
  onSubmit: (
    email: string,
    role: OrganizationRole,
    membershipDurationSeconds: number | null
  ) => void;
}) => {
  const { t } = useI18n();
  const [email, setEmail] = createSignal('');
  const [role, setRole] = createSignal<OrganizationRole>('member');
  const [duration, setDuration] = createSignal<number | null>(null);

  const [errors, setErrors] = createSignal(new Map());
  const [isFormValid, setIsFormValid] = createSignal(false);

  const validateField = (field: string, value: string) => {
    if (field === 'email') {
      if (value.length === 0) {
        errors().set(field, t('organization.errors.emailRequired'));
      } else if (!EMAIL_PATTERN.test(value)) {
        errors().set(field, t('organization.errors.invalidEmail'));
      } else {
        errors().delete(field);
      }
    }

    setErrors(new Map(errors()));
    setIsFormValid(errors().size === 0);
  };

  {
    /* Adding a new member just requires a valid email address */
  }
  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (isFormValid()) {
          props.onSubmit(email(), role(), duration());
        }
      }}
    >
      <FormItem
        label={t('common.email')}
        id="email"
        value={email()!}
        placeholder={t('organization.enterMemberEmail')}
        onInput={(value: string | number | boolean) => {
          const strValue = value as string;
          setEmail(strValue);
          validateField('email', strValue);
        }}
      >
        <div class="error">{errors().get('email')}</div>
      </FormItem>
      <div class={style['form-input']}>
        <Dropdown
          id="invite-role"
          name="role"
          label={t('organization.role')}
          items={[
            {
              name: t('organization.roleAdmin'),
              value: 'admin',
            },
            {
              name: t('organization.roleManager'),
              value: 'manager',
            },
            {
              name: t('organization.roleEditor'),
              value: 'editor',
            },
            {
              name: t('organization.rolePublisher'),
              value: 'publisher',
            },
            {
              name: t('organization.roleDeviceManager'),
              value: 'device_manager',
            },
            {
              name: t('organization.roleMember'),
              value: 'member',
            },
            {
              name: t('organization.roleGuest'),
              value: 'guest',
            },
            ...addonRoleItems(store.permissions?.addonRoles, t),
          ]}
          defaultValue={role()}
          onSelectChange={(value: string | null) => {
            if (!value) {
              return;
            }
            setRole(value as OrganizationRole);
          }}
        />
      </div>
      <div class={style['form-input']}>
        <Dropdown
          id="invite-duration"
          name="membership_duration_seconds"
          label={t('organization.accessDuration')}
          items={[
            { name: t('organization.accessUnlimited'), value: 'unlimited' },
            ...MEMBERSHIP_DURATIONS.map(({ seconds, key }) => ({
              name: t(key),
              value: String(seconds),
            })),
          ]}
          defaultValue="unlimited"
          onSelectChange={(value) =>
            setDuration(value && value !== 'unlimited' ? Number(value) : null)
          }
        />
        <p>{t('organization.accessDurationHelp')}</p>
      </div>
      <div class={style['form-actions']} data-modal-actions>
        <Button
          label={t('common.add')}
          type="submit"
          disabled={!isFormValid()}
          color="primary"
        />
      </div>
    </form>
  );
};
