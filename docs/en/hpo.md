# Hyperparameter Optimization

HAutoML provides five Hyperparameter Optimization (HPO) algorithms to automatically discover the best configuration for each candidate model. Users can select their preferred strategy when configuring a training job in the UI or via API.

---

## Supported Algorithms

| Option | Method | Overview |
|---|---|---|
| `grid_search` | **Grid Search** | Exhaustively evaluates every combination in the parameter space; thorough, though slower on large search spaces. |
| `random_search` | **Random Search** | Samples a fixed number of random configurations (default 20 trials); often more efficient than Grid Search when only a few hyperparameters dominate. |
| `bayesian_search` | **Bayesian Optimization** | Builds a probabilistic surrogate model to choose promising configurations sequentially (default 25 evaluations). |
| `genetic_algorithm` | **Genetic Algorithm** | Evolves a population of configurations across generations using selection, crossover, and mutation. |
| `tpe_search` *(default)* | **TPE (Tree-structured Parzen Estimator)** | Modern Optuna-based optimization (default up to 30 trials) offering a strong balance between convergence speed and model accuracy. |

---

## Time & Resource Safeguards

All search algorithms share three built-in safeguards to prevent wasted compute:

- **Time Budget Enforcement**: When a training timeout is set, search stops cleanly at the deadline and returns the best configuration found so far.
- **Early Stopping**: Halts search automatically if the best score stops improving meaningfully over consecutive trials.
- **Trial Pruning**: After an initial warm-up phase, unpromising configurations are terminated early if their initial cross-validation folds underperform prior trials.

---

## Extensible Model Spaces

Default search spaces for each problem type (classification, regression, time series) are defined declaratively in YAML files under `src/backend/assets/`, making it straightforward for administrators to tune parameter ranges or register new models.

