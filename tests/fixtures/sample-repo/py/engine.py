from .utils import normalize_score


class ScoreEngine:
    """Computes final ranking score."""

    def compute(self, base: float, bonus: float = 0.0) -> float:
        """Return normalized score."""
        if base < 0 or bonus < 0:
            return 0.0
        return normalize_score(base + bonus)


async def run_pipeline(items: list[float]) -> list[float]:
    engine = ScoreEngine()
    return [engine.compute(x, 0.1) for x in items]
