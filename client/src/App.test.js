import { render, screen, fireEvent } from '@testing-library/react';
import HomePage from './components/HomePage';

const mockNavigate = jest.fn();

jest.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate
}), { virtual: true });

describe('HomePage', () => {
  beforeEach(() => {
    mockNavigate.mockReset();
  });

  test('renders CollabWrite join form and toggles private room password field', () => {
    render(<HomePage />);

    expect(screen.getByText(/^CollabWrite$/i)).toBeInTheDocument();
    expect(screen.getByText(/Built by Siddhi Pawar/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Your name/i)).toBeInTheDocument();
    expect(screen.getByLabelText(/Room name/i)).toBeInTheDocument();

    const toggle = screen.getByLabelText(/Private room toggle/i);
    expect(toggle).not.toBeChecked();

    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
    expect(screen.getByLabelText(/Room password/i)).toBeRequired();
  });

  test('navigates to normalized room slug with state on submit', () => {
    render(<HomePage />);

    fireEvent.change(screen.getByLabelText(/Your name/i), { target: { value: 'Alex' } });
    fireEvent.change(screen.getByLabelText(/Room name/i), { target: { value: 'My Project Brief' } });
    fireEvent.click(screen.getByRole('button', { name: /Join room/i }));

    expect(mockNavigate).toHaveBeenCalledWith('/my-project-brief', {
      state: { userName: 'Alex', password: '' }
    });
  });
});
