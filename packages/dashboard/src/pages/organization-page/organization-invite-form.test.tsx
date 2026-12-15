import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@solidjs/testing-library';
import { I18nProvider } from '../../i18n';
import { OrganizationInviteForm } from './organization-invite-form';

const renderForm = (onSubmit = vi.fn()) => {
  render(() => (
    <I18nProvider>
      <OrganizationInviteForm organizationId="org-1" onSubmit={onSubmit} />
    </I18nProvider>
  ));
  return onSubmit;
};

const typeEmail = (value: string) =>
  fireEvent.input(screen.getByLabelText('Email'), { target: { value } });

describe('OrganizationInviteForm', () => {
  it('invites addresses with dots, plus signs and subdomains', () => {
    const onSubmit = renderForm();

    typeEmail('taylor.brooks+signage@mail.example.co.uk');
    expect(screen.queryByText('Invalid email')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Add'));

    expect(onSubmit).toHaveBeenCalledWith(
      'taylor.brooks+signage@mail.example.co.uk',
      'member',
      null
    );
  });

  it.each([
    ['3600', 3600],
    ['10800', 10800],
    ['86400', 86400],
    ['604800', 604800],
    ['unlimited', null],
  ])('submits the selected access duration %s', (value, seconds) => {
    const onSubmit = renderForm();
    typeEmail('support@example.com');
    fireEvent.change(screen.getByLabelText('Access duration'), {
      target: { value },
    });
    fireEvent.click(screen.getByText('Add'));
    expect(onSubmit).toHaveBeenCalledWith(
      'support@example.com',
      'member',
      seconds
    );
    expect(
      screen.getByText(
        'Starts when the invitation is accepted. Access is automatically revoked when the duration ends.'
      )
    ).toBeInTheDocument();
  });

  it('rejects missing and malformed addresses', () => {
    const onSubmit = renderForm();

    typeEmail('taylor');
    expect(screen.getByText('Invalid email')).toBeInTheDocument();
    typeEmail('alex@example..com');
    expect(screen.getByText('Invalid email')).toBeInTheDocument();
    typeEmail('alex@.example.com');
    expect(screen.getByText('Invalid email')).toBeInTheDocument();
    typeEmail('');
    expect(screen.getByText('Email is required')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Add'));

    expect(onSubmit).not.toHaveBeenCalled();
  });
});
