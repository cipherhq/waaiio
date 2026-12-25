'use client';

export default function PrivacyChoicesButton({ className }: { className?: string }) {
  return (
    <button
      onClick={() => {
        localStorage.removeItem('waaiio_cookie_consent');
        window.location.reload();
      }}
      className={className}
    >
      Your Privacy Choices
    </button>
  );
}
